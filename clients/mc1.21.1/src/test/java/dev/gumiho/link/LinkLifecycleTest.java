package dev.gumiho.link;

import com.google.gson.*;
import com.sun.net.httpserver.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import java.util.function.BooleanSupplier;
import static dev.gumiho.link.LinkAction.Outcome.*;
import static dev.gumiho.link.LinkData.*;

/**
 * RH-01 lifecycle regression (scenarios L01-L11 / E01-E11 of the accepted architecture as applicable to the client).
 * Pure Java: a synthetic loopback relay stands in for the real one, so no Minecraft, Node, credential or live service is used.
 */
public final class LinkLifecycleTest {
    private static int checks;
    private static void check(boolean yes,String why) { checks++; if(!yes) throw new AssertionError(why); }
    private static void await(BooleanSupplier ready,String why) throws Exception {
        long end=System.nanoTime()+15_000_000_000L;
        while(!ready.getAsBoolean() && System.nanoTime()<end) Thread.sleep(25);
        check(ready.getAsBoolean(),why);
    }
    static final String SELF="00000000-0000-0000-0000-000000000001", OTHER="00000000-0000-0000-0000-000000000002";
    static final String EPOCH="11111111-1111-1111-1111-111111111111";
    static String token(String prefix,char fill) { return prefix+String.valueOf(fill).repeat(43); }
    static final String MEMBER_KEY=token("gl1_",'a'), NEW_KEY=token("gl1_",'b');

    /** Synthetic relay with programmable per-route behavior. */
    static final class Relay implements AutoCloseable {
        interface Handler { void handle(HttpExchange e) throws Exception; }
        final HttpServer server; final ExecutorService executor=Executors.newVirtualThreadPerTaskExecutor();
        final Map<String,Handler> routes=new ConcurrentHashMap<>();
        final Map<String,AtomicInteger> hits=new ConcurrentHashMap<>();
        volatile CountDownLatch sessionGate;
        Relay() throws IOException {
            server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0); server.setExecutor(executor);
            server.createContext("/",e -> {
                String key=e.getRequestMethod()+" "+e.getRequestURI().getPath();
                hits.computeIfAbsent(key,k -> new AtomicInteger()).incrementAndGet();
                try {
                    e.getRequestBody().readAllBytes();
                    if(key.equals("GET /v1/session") && sessionGate!=null) sessionGate.await();
                    Handler h=routes.get(key);
                    if(h!=null) h.handle(e); else defaults(e,key);
                } catch(Exception error) { e.close(); }
            });
            server.start();
        }
        URI url() { return endpoint("http://127.0.0.1:"+server.getAddress().getPort()); }
        int hits(String key) { AtomicInteger n=hits.get(key); return n==null?0:n.get(); }
        static void send(HttpExchange e,int status,String body) throws IOException {
            byte[] b=body.getBytes(StandardCharsets.UTF_8); e.getResponseHeaders().add("Content-Type","application/json");
            e.sendResponseHeaders(status,b.length==0?-1:b.length); if(b.length>0) e.getResponseBody().write(b); e.close();
        }
        static Handler status(int status,String code) { return e -> send(e,status,"{\"error\":\""+code+"\"}"); }
        static Handler drop() { return HttpExchange::close; }
        static Handler delay(long ms,String body) { return e -> { Thread.sleep(ms); send(e,200,body); }; }
        void defaults(HttpExchange e,String key) throws IOException {
            switch(key) {
                case "GET /v1/session" -> send(e,200,"{\"protocol\":1,\"liveTtlMs\":5000,\"epoch\":\""+EPOCH+"\",\"nextSequence\":1,"
                        +"\"team\":{\"name\":\"T\"},\"self\":{\"id\":\""+SELF+"\",\"name\":\"Me\",\"role\":\"FOUNDER\"}}");
                case "GET /v1/snapshot" -> send(e,200,"{\"protocol\":1,\"epoch\":\""+EPOCH+"\",\"serverTime\":1,\"pings\":[],\"members\":["
                        +member(SELF,"Me","FOUNDER")+","+member(OTHER,"Other","MEMBER")+"]}");
                case "POST /v1/me/token" -> send(e,200,"{\"token\":\""+NEW_KEY+"\"}");
                case "POST /v1/teams","POST /v1/join" -> send(e,200,"{\"token\":\""+NEW_KEY+"\"}");
                case "POST /v1/invites" -> send(e,200,"{\"token\":\""+token("gli_",'c')+"\"}");
                default -> send(e,200,"{}");
            }
        }
        static String member(String id,String name,String role) {
            return "{\"id\":\""+id+"\",\"name\":\""+name+"\",\"role\":\""+role+"\",\"online\":true,\"location\":null,\"stats\":null,\"validForMs\":5000}";
        }
        public void close() { server.stop(0); executor.close(); }
    }
    /** A LinkClient plus the 100 ms game-sample feed that production supplies every tick. */
    static final class Rig implements AutoCloseable {
        final LinkClient client=new LinkClient(); final ScheduledExecutorService feed=Executors.newSingleThreadScheduledExecutor(r -> { Thread t=new Thread(r,"lifecycle-feed"); t.setDaemon(true); return t; });
        final AtomicReference<Sample> sample=new AtomicReference<>(sample("minecraft:overworld"));
        final AtomicBoolean feeding=new AtomicBoolean(true);
        Rig() { client.sample(sample.get()); feed.scheduleAtFixedRate(() -> { if(feeding.get()) client.sample(sample.get()); },0,100,TimeUnit.MILLISECONDS); }
        static Sample sample(String dimension) {
            return new Sample(new Context(serverKey("play.test"),dimension),new Position(1,64,2),new Stats(20,20,20,null,"minecraft:air","minecraft:air"));
        }
        void connect(Relay relay) { client.connect(relay.url().toString(),MEMBER_KEY,Sharing.none()); }
        void awaitConnected() throws Exception { await(() -> client.view().members().size()==2 && client.identity()!=null,"connected with roster"); }
        public void close() { feed.shutdownNow(); client.close(); }
    }
    /** Collects observer calls. */
    static final class Obs implements java.util.function.Consumer<LinkAction.Result> {
        final List<LinkAction.Result> results=Collections.synchronizedList(new ArrayList<>());
        public void accept(LinkAction.Result r) { results.add(r); }
        int count() { return results.size(); }
        LinkAction.Result only() { return results.get(0); }
    }
    static void drain(LinkAction a) throws Exception { await(a::terminal,"action reaches a terminal state"); Thread.sleep(150); }

    public static void main(String[] args) throws Exception { System.out.println("Link lifecycle: "+run()+" checks passed"); }
    static int run() throws Exception {
        classification(); localRejection(); queuedCancellation(); contextInvalidation(); detachKeepsResult(); duplicateSuppression();
        observerSafety(); transportOutcomes(); actionLocalRejection(); authenticationAndTransport(); lateResponses();
        credentialPreservation(); shutdownOwnership(); provisioningConsent();
        return checks;
    }

    // E01-E11: typed classification matrix
    private static void classification() {
        record Case(int status,String code,LinkError.Kind kind,LinkAction.Outcome outcome,boolean preserves) { }
        for(Case c:List.of(
                new Case(400,"invalid_role",LinkError.Kind.ACTION_REJECTED,REJECTED,true),
                new Case(403,"forbidden",LinkError.Kind.ACTION_REJECTED,REJECTED,true),
                new Case(404,"not_found",LinkError.Kind.ACTION_REJECTED,REJECTED,true),
                new Case(409,"name_in_use",LinkError.Kind.ACTION_REJECTED,REJECTED,true),
                new Case(409,"stale_sequence",LinkError.Kind.SESSION_REFRESH,FAILED,false),
                new Case(409,"refresh_session",LinkError.Kind.SESSION_REFRESH,FAILED,false),
                new Case(409,"",LinkError.Kind.SESSION_REFRESH,FAILED,false),
                new Case(429,"ping_rate_limited",LinkError.Kind.RATE_LIMITED,REJECTED,true),
                new Case(429,"rate_limited",LinkError.Kind.RATE_LIMITED,REJECTED,false),
                new Case(401,"unauthorized",LinkError.Kind.AUTHENTICATION,FAILED,false),
                new Case(500,"internal_error",LinkError.Kind.UNAVAILABLE,UNKNOWN,false),
                new Case(503,"",LinkError.Kind.UNAVAILABLE,UNKNOWN,false),
                new Case(302,"",LinkError.Kind.UNKNOWN,UNKNOWN,false))) {
            var r=LinkError.classify(new LinkHttp.Failure(c.status,c.code,true),false);
            check(r.kind()==c.kind() && r.outcome()==c.outcome() && r.preservesConnection()==c.preserves(),"classify "+c);
        }
        var local=LinkError.classify(new LinkHttp.Failure(413,"request_too_large",false),false);
        check(local.outcome()==REJECTED && !local.delivered() && local.preservesConnection(),"oversized request is a local rejection");
        var malformed=LinkError.classify(new ExecutionException(new LinkHttp.Malformed()),false);
        check(malformed.kind()==LinkError.Kind.MALFORMED && malformed.outcome()==UNKNOWN && !malformed.preservesConnection(),"malformed answer is unknown");
        check(LinkError.classify(new LinkHttp.Malformed(),true).kind()==LinkError.Kind.UNCERTAIN_CREDENTIAL,"credential-bearing malformed answer is uncertain");
        check(LinkError.classify(new java.net.ConnectException(),false).outcome()==FAILED,"connection refused was never delivered");
        check(LinkError.classify(new java.io.IOException(),false).outcome()==UNKNOWN,"lost transport result is unknown");
        check(LinkError.classify(new java.io.IOException(),true).kind()==LinkError.Kind.UNCERTAIN_CREDENTIAL,"lost credential result is uncertain");
        check(LinkError.classify(new IllegalStateException(),false).outcome()==UNKNOWN,"unexpected exception stays conservative");
        String text=LinkAction.Result.class.getName()+new LinkAction.Result(1,LinkAction.Type.INVITE,SUCCESS,null,200,"",true,
                JsonParser.parseString("{\"token\":\"gli_secret\"}").getAsJsonObject());
        check(!text.contains("secret"),"result toString never prints the answer");
    }

    // Scenario 1: queue rejection completes locally and exactly once
    private static void localRejection() throws Exception {
        try(Rig rig=new Rig()) {
            Obs obs=new Obs();
            LinkAction a=rig.client.rotateToken(obs);
            check(!a.admitted() && a.terminal() && a.result().outcome()==REJECTED && a.result().error()==LinkError.Kind.LOCAL,"disconnected submit rejected locally");
            check(obs.count()==1 && obs.only().code().equals("not_connected"),"rejection delivered once");
            check(!rig.client.ping(new Position(1,2,3),"HELP",List.of()).admitted(),"ping without audience rejected locally");
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);
            List<LinkAction> queued=new ArrayList<>();
            for(int i=0;i<8;i++) queued.add(rig.client.clearPings(null));
            Obs obs=new Obs(); LinkAction ninth=rig.client.clearPings(obs);
            check(queued.stream().allMatch(LinkAction::admitted),"eight actions admitted");
            check(!ninth.admitted() && ninth.result().code().equals("queue_full") && obs.count()==1,"ninth action rejected locally as queue_full");
            relay.sessionGate.countDown();
            for(LinkAction a:queued) drain(a);
            check(queued.stream().allMatch(a -> a.result().outcome()==SUCCESS),"admitted actions still complete");
        }
    }

    // Scenario 2: queued cancellation exactly once, never transmitted
    private static void queuedCancellation() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);
            Obs obs=new Obs(); LinkAction a=rig.client.removeMember(OTHER,obs);
            check(rig.client.cancel(a),"queued action cancelled");
            check(!rig.client.cancel(a),"second cancel is a no-op");
            relay.sessionGate.countDown();
            drain(a); rig.awaitConnected();
            check(a.result().outcome()==CANCELLED && !a.result().transmitted() && obs.count()==1,"cancelled exactly once");
            check(relay.hits("DELETE /v1/members/"+OTHER)==0,"cancelled action never reached the relay");
        }
    }

    // Scenario 3: context invalidation cannot strand a busy screen
    private static void contextInvalidation() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);
            Obs obs=new Obs(); LinkAction a=rig.client.setRole(OTHER,"OFFICER",obs);
            rig.sample.set(Rig.sample("minecraft:the_nether")); rig.client.sample(rig.sample.get());
            await(() -> obs.count()==1,"context change completes the action");
            check(obs.only().outcome()==CANCELLED && obs.only().code().equals("context_changed"),"context_changed cancellation");
            LinkAction b=rig.client.removeMember(OTHER,null);
            rig.client.disconnect(); await(b::terminal,"disconnect completes queued action");
            check(b.result().outcome()==CANCELLED && b.result().code().equals("disconnected"),"disconnect cancellation");
            relay.sessionGate.countDown();
        }
    }

    // Scenario 4: presentation detach keeps the result
    private static void detachKeepsResult() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("PUT /v1/members/"+OTHER+"/role",Relay.delay(300,"{}"));
            rig.connect(relay); rig.awaitConnected();
            Obs screen=new Obs(); AtomicReference<LinkAction.Subscription> sub=new AtomicReference<>();
            LinkAction a=rig.client.setRole(OTHER,"OFFICER",null);
            sub.set(a.observe(screen)); sub.get().detach();
            drain(a);
            check(screen.count()==0,"detached observer is not called");
            check(a.result().outcome()==SUCCESS,"detached action still has its result");
            Obs late=new Obs(); a.observe(late);
            await(() -> late.count()==1,"late observer receives the stored result once");
            Thread.sleep(100); check(late.count()==1,"stored result delivered once");
        }
    }

    // Scenario 5: duplicate completion suppressed
    private static void duplicateSuppression() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);
            Obs obs=new Obs(); LinkAction a=rig.client.clearPings(obs);
            check(rig.client.cancel(a),"cancelled while queued");
            check(!a.finish(new LinkAction.Result(a.id,a.type,SUCCESS,null,200,"",true,null)),"second terminal transition refused");
            relay.sessionGate.countDown(); Thread.sleep(1500);
            check(obs.count()==1 && a.result().outcome()==CANCELLED,"one completion only");
        }
    }

    // Scenarios 9-10: observer exceptions and reentrancy
    private static void observerSafety() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            rig.connect(relay); rig.awaitConnected();
            LinkAction bad=rig.client.clearPings(r -> { throw new IllegalStateException("observer failure"); });
            drain(bad);
            check(bad.result().outcome()==SUCCESS,"action completed despite observer exception");
            Obs next=new Obs(); LinkAction ok=rig.client.clearPings(next); drain(ok);
            check(next.count()==1 && next.only().outcome()==SUCCESS,"worker still serves actions after observer exception");
            // Reentry: the observer (running on the worker thread with the direct executor) submits another action.
            Obs inner=new Obs(); AtomicReference<LinkAction> chained=new AtomicReference<>();
            LinkAction outer=rig.client.clearPings(r -> chained.set(rig.client.removeMember(OTHER,inner)));
            await(() -> chained.get()!=null,"observer reentered the client");
            await(() -> inner.count()==1,"reentrant action completes without deadlock");
            check(inner.only().outcome()==SUCCESS,"reentrant action succeeded");
            LinkAction closer=rig.client.clearPings(r -> rig.client.disconnect());
            drain(closer); check(!rig.client.requested(),"observer may disconnect from its callback");
        }
    }

    // Scenarios 6 and 8: transport exceptions and lost mutation responses
    private static void transportOutcomes() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("PUT /v1/members/"+OTHER+"/role",Relay.drop());
            relay.routes.put("POST /v1/me/token",Relay.drop());
            rig.connect(relay); rig.awaitConnected();
            Obs role=new Obs(); LinkAction a=rig.client.setRole(OTHER,"OFFICER",role); drain(a);
            check(a.result().outcome()==UNKNOWN && a.result().transmitted() && role.count()==1,"lost mutation response is UNKNOWN");
            check(a.result().error()==LinkError.Kind.TRANSPORT,"lost response typed as transport");
            await(() -> rig.client.view().members().size()==2 && rig.client.requested(),"connection recovers after backoff");
            Obs rotate=new Obs(); LinkAction r=rig.client.rotateToken(rotate); drain(r);
            check(r.result().outcome()==UNKNOWN && r.result().error()==LinkError.Kind.UNCERTAIN_CREDENTIAL,"lost rotation result is uncertain credential authority");
            check(rig.client.unclaimedCredentials().isEmpty(),"no credential invented for an unknown result");
        }
        Relay dead=new Relay(); URI gone=dead.url(); dead.close();
        try(Rig rig=new Rig()) {
            rig.client.connect(gone.toString(),MEMBER_KEY,Sharing.none());
            Obs obs=new Obs(); LinkAction a=rig.client.clearPings(obs);
            drain(a);
            check(a.terminal() && obs.count()==1 && a.result().outcome()!=SUCCESS,"dead endpoint ends in a terminal outcome (AUD-013)");
            check(!a.result().transmitted() || a.result().outcome()==UNKNOWN,"never-sent action is not reported as transmitted success");
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("POST /v1/invites",e -> Relay.send(e,200,"not json"));
            rig.connect(relay); rig.awaitConnected();
            LinkAction a=rig.client.invite(null); drain(a);
            check(a.result().outcome()==UNKNOWN && a.result().error()==LinkError.Kind.MALFORMED,"malformed 2xx answer is UNKNOWN/MALFORMED");
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("POST /v1/invites",e -> Relay.send(e,200,"{\"token\":\"not-an-invite\"}"));
            rig.connect(relay); rig.awaitConnected();
            LinkAction a=rig.client.invite(null); drain(a);
            check(a.result().outcome()==UNKNOWN && a.result().answer()==null,"invalid credential format never reaches presentation");
        }
    }

    // Scenario 12: action-local rejection preserves valid session state (AUD-018)
    private static void actionLocalRejection() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("PUT /v1/members/"+OTHER+"/role",Relay.status(403,"forbidden"));
            relay.routes.put("POST /v1/pings",Relay.status(429,"ping_rate_limited"));
            rig.connect(relay); rig.awaitConnected();
            int sessions=relay.hits("GET /v1/session");
            Obs obs=new Obs(); LinkAction a=rig.client.setRole(OTHER,"OFFICER",obs); drain(a);
            check(a.result().outcome()==REJECTED && a.result().status()==403 && a.result().code().equals("forbidden"),"403 forbidden is a typed rejection");
            LinkAction p=rig.client.ping(new Position(1,2,3),"HELP",List.of("MEMBER")); drain(p);
            check(p.result().outcome()==REJECTED && p.result().error()==LinkError.Kind.RATE_LIMITED,"ping rate limit is typed");
            Thread.sleep(1300);
            check(rig.client.view().members().size()==2 && rig.client.identity()!=null,"roster and identity survive rejection");
            check(rig.client.status().startsWith("Connected"),"status stays connected");
            check(relay.hits("GET /v1/session")==sessions,"no session teardown after rejection");
            LinkAction next=rig.client.clearPings(null);
            await(next::terminal,"next action runs without connection backoff");
            check(next.result().outcome()==SUCCESS,"no backoff after rejection");
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("DELETE /v1/me/pings",Relay.status(409,"stale_sequence"));
            rig.connect(relay); rig.awaitConnected();
            int sessions=relay.hits("GET /v1/session");
            LinkAction a=rig.client.clearPings(null); drain(a);
            check(a.result().outcome()==FAILED && a.result().error()==LinkError.Kind.SESSION_REFRESH,"stale sequence is a session refresh");
            relay.routes.remove("DELETE /v1/me/pings");
            await(() -> relay.hits("GET /v1/session")>sessions && rig.client.identity()!=null,"session refreshed without disconnecting");
            check(rig.client.requested(),"connection request retained across refresh");
        }
    }

    // Scenario 13: authentication and transport keep conservative handling
    private static void authenticationAndTransport() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("DELETE /v1/members/"+OTHER,Relay.status(401,"unauthorized"));
            rig.connect(relay); rig.awaitConnected();
            Obs obs=new Obs(); LinkAction a=rig.client.removeMember(OTHER,obs); drain(a);
            check(a.result().outcome()==FAILED && a.result().error()==LinkError.Kind.AUTHENTICATION && obs.count()==1,"401 is an authentication failure");
            await(() -> !rig.client.requested(),"401 still drops the connection request");
            check(rig.client.view().members().isEmpty() && rig.client.status().startsWith("Credential rejected"),"credential rejected state");
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("DELETE /v1/members/"+OTHER,Relay.status(503,"unavailable"));
            rig.connect(relay); rig.awaitConnected();
            LinkAction a=rig.client.removeMember(OTHER,null); drain(a);
            check(a.result().outcome()==UNKNOWN && a.result().error()==LinkError.Kind.UNAVAILABLE,"5xx on a mutation is not confirmed failure");
            await(() -> rig.client.status().startsWith("Link unavailable"),"server errors keep conservative teardown");
            check(rig.client.view().members().isEmpty(),"data cleared after server error");
        }
    }

    // Scenario 14: late responses cannot restore invalid context or state
    private static void lateResponses() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("PUT /v1/team/founder",Relay.delay(600,"{}"));
            rig.connect(relay); rig.awaitConnected();
            Obs obs=new Obs(); LinkAction a=rig.client.transferFounder(OTHER,obs);
            await(() -> relay.hits("PUT /v1/team/founder")>0,"mutation transmitted");
            rig.client.disconnect();
            await(() -> obs.count()==1,"late response still completes the action");
            check(obs.only().outcome()==SUCCESS,"transmitted action reports its confirmed result");
            Thread.sleep(1500);
            check(!rig.client.requested() && rig.client.view().members().isEmpty() && rig.client.identity()==null,"late response did not resurrect connection state");
            check(rig.client.status().startsWith("Disconnected"),"explicit disconnect remains authoritative");
            check(relay.hits("GET /v1/snapshot")>0,"fixture saw earlier traffic");
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("DELETE /v1/members/"+OTHER,Relay.delay(600,"{}"));
            rig.connect(relay); rig.awaitConnected();
            LinkAction a=rig.client.removeMember(OTHER,null);
            await(() -> relay.hits("DELETE /v1/members/"+OTHER)>0,"transmitted");
            rig.sample.set(Rig.sample("minecraft:the_end")); rig.client.sample(rig.sample.get());
            drain(a);
            check(a.result().outcome()==SUCCESS,"world change does not erase a transmitted result");
            check(rig.client.status().startsWith("World changed") || rig.client.status().startsWith("Connect"),"context change keeps its own status");
        }
    }

    // Scenario 11: received credentials survive screen, revision and context changes
    private static void credentialPreservation() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("POST /v1/me/token",Relay.delay(500,"{\"token\":\""+NEW_KEY+"\"}"));
            List<LinkClient.Receipt> saved=Collections.synchronizedList(new ArrayList<>());
            rig.client.setCredentialSink(r -> { saved.add(r); return true; });
            rig.connect(relay); rig.awaitConnected();
            Obs screen=new Obs();
            LinkAction a=rig.client.rotateToken(null);
            a.observe(screen).detach();                       // screen closed immediately
            await(() -> relay.hits("POST /v1/me/token")>0,"rotation transmitted");
            rig.sample.set(Rig.sample("minecraft:the_nether")); rig.client.sample(rig.sample.get());   // context generation changes
            drain(a);
            check(a.result().outcome()==SUCCESS && saved.size()==1 && saved.get(0).token().equals(NEW_KEY),"rotated key reached the sink with no screen and a new context");
            check(a.result().answer()==null,"sink-handled credential is not exposed to presentation");
            check(rig.client.unclaimedCredentials().isEmpty(),"sink acceptance releases the in-memory copy");
            check(rig.client.requested(),"existing connection request continues with the new key");
            check(!saved.get(0).toString().contains(NEW_KEY),"receipt toString redacted");
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("POST /v1/me/token",Relay.delay(500,"{\"token\":\""+NEW_KEY+"\"}"));
            List<LinkClient.Receipt> saved=Collections.synchronizedList(new ArrayList<>());
            rig.client.setCredentialSink(r -> { saved.add(r); return true; });
            rig.connect(relay); rig.awaitConnected();
            LinkAction a=rig.client.rotateToken(null);
            await(() -> relay.hits("POST /v1/me/token")>0,"rotation transmitted");
            rig.client.disconnect();                          // explicit disconnect during the request
            drain(a);
            check(saved.size()==1 && !rig.client.requested(),"credential preserved and no implicit reconnect after explicit disconnect");
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            // Sink failure: the credential stays available in memory and goes to the observer rather than being discarded.
            rig.client.setCredentialSink(r -> { throw new IllegalStateException("disk full"); });
            rig.connect(relay); rig.awaitConnected();
            Obs obs=new Obs(); LinkAction a=rig.client.rotateToken(obs); drain(a);
            check(rig.client.unclaimedCredentials().size()==1,"failed sink leaves the credential retained");
            check(obs.only().answer()!=null,"unhandled credential still reaches an attached observer");
            rig.client.forgetUnclaimed(a.id); check(rig.client.unclaimedCredentials().isEmpty(),"explicit release");
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("POST /v1/join",Relay.delay(600,"{\"token\":\""+NEW_KEY+"\"}"));
            List<LinkClient.Receipt> saved=Collections.synchronizedList(new ArrayList<>());
            rig.client.setCredentialSink(r -> { saved.add(r); return true; });
            LinkAction a=rig.client.provision(relay.url().toString(),token("gli_",'z'),"Me","",null);
            await(() -> relay.hits("POST /v1/join")>0,"join transmitted");
            rig.client.connect(relay.url().toString(),MEMBER_KEY,Sharing.none());   // revision changes mid-request
            drain(a);
            check(a.result().outcome()==SUCCESS && saved.size()==1 && saved.get(0).type()==LinkAction.Type.PROVISION,"provisioned key survives a connection revision change");
            check(saved.get(0).endpoint().equals(relay.url()),"receipt carries the issuing endpoint");
        }
    }

    // Scenario 7: shutdown does not silently discard action ownership
    private static void shutdownOwnership() throws Exception {
        try(Relay relay=new Relay()) {
            Rig rig=new Rig();
            relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);
            Obs queued=new Obs(); LinkAction q=rig.client.removeMember(OTHER,queued);
            rig.client.close();
            await(() -> queued.count()==1,"queued action completed by shutdown");
            check(q.result().outcome()==CANCELLED && q.result().code().equals("shutdown"),"shutdown cancels queued action");
            Obs after=new Obs(); LinkAction late=rig.client.clearPings(after);
            check(late.result().outcome()==REJECTED && late.result().code().equals("closed") && after.count()==1,"submit after close is rejected locally");
            relay.sessionGate.countDown(); rig.feed.shutdownNow();
        }
        try(Relay relay=new Relay()) {
            Rig rig=new Rig();
            relay.routes.put("DELETE /v1/members/"+OTHER,Relay.delay(400,"{}"));
            rig.connect(relay); rig.awaitConnected();
            Obs obs=new Obs(); LinkAction a=rig.client.removeMember(OTHER,obs);
            await(() -> relay.hits("DELETE /v1/members/"+OTHER)>0,"mutation in flight");
            rig.client.close();
            await(() -> obs.count()==1,"in-flight action completes through shutdown");
            check(a.result().outcome()==SUCCESS || a.result().outcome()==UNKNOWN,"in-flight action ends SUCCESS or UNKNOWN, never silently");
            rig.feed.shutdownNow();
        }
    }

    // Scenario 15: explicit consent and no automatic sharing remain intact
    private static void provisioningConsent() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            Obs obs=new Obs();
            LinkAction a=rig.client.provision(relay.url().toString(),token("glb_",'o'),"Me","Team",obs); drain(a);
            check(a.result().outcome()==SUCCESS && obs.only().answer()!=null,"without a sink the observer receives the credential");
            check(!rig.client.requested(),"provisioning never connects");
            Thread.sleep(1300);
            check(relay.hits("PUT /v1/me/status")==0 && relay.hits("GET /v1/session")==0,"no status upload or session after provisioning");
            Obs bad=new Obs();
            relay.routes.put("POST /v1/join",Relay.status(403,"forbidden"));
            LinkAction rejected=rig.client.provision(relay.url().toString(),token("gli_",'q'),"Me","",bad); drain(rejected);
            check(rejected.result().outcome()==REJECTED && bad.count()==1 && rig.client.unclaimedCredentials().size()<=1,"rejected join ends REJECTED without a credential");
        }
    }
}
