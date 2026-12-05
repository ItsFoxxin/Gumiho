package dev.gumiho.link;

import com.google.gson.JsonObject;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import static dev.gumiho.link.LinkAction.Outcome.*;
import static dev.gumiho.link.LinkData.*;
import static dev.gumiho.link.LinkLifecycleTest.*;

/**
 * F03 (lock-free dispatch), F04 (transport phase), F06 (relay error semantics), F07 (observer contract) and the
 * lifecycle race/shutdown/presentation requirements. Deterministic fault injection against a synthetic loopback relay.
 */
final class LinkDispatchTest {
    static void run() throws Exception {
        callbacksRunOutsideLocks(); crossThreadReentry(); executorRejectionKeepsOutcomes(); deferredExecutorAndShutdown();
        observerContract(); cancellationRace(); shutdownWithProvisioning(); presentationTickets(); transportPhases(); relayErrorSemantics();
    }

    // F03: no callback may run while this thread holds a client monitor, for every public entry that can complete an action
    private static void callbacksRunOutsideLocks() throws Exception {
        List<String> violations=Collections.synchronizedList(new ArrayList<>());
        for(String entry:List.of("connect","disconnect","sample","cancel","submitRejected","queueFull","close")) {
            try(Relay relay=new Relay(); Rig rig=new Rig()) {
                relay.sessionGate=new CountDownLatch(1);
                rig.connect(relay);
                AtomicInteger seen=new AtomicInteger();
                java.util.function.Consumer<LinkAction.Result> watch=r -> { seen.incrementAndGet(); if(Thread.holdsLock(rig.client)) violations.add(entry); };
                if(entry.equals("queueFull")) {
                    for(int i=0;i<8;i++) rig.client.clearPings(null);
                    rig.client.clearPings(watch);
                } else if(entry.equals("submitRejected")) {
                    rig.client.disconnect(); rig.client.rotateToken(watch);
                } else {
                    LinkAction a=rig.client.clearPings(watch);
                    switch(entry) {
                        case "connect" -> rig.client.connect(relay.url().toString(),MEMBER_KEY,Sharing.none());
                        case "disconnect" -> rig.client.disconnect();
                        case "sample" -> { rig.sample.set(Rig.sample("minecraft:the_end")); rig.client.sample(rig.sample.get()); }
                        case "cancel" -> rig.client.cancel(a);
                        case "close" -> rig.client.close();
                    }
                }
                await(() -> seen.get()>=1,"callback delivered for "+entry);
                relay.sessionGate.countDown();
            }
        }
        check(violations.isEmpty(),"callbacks never ran under a lifecycle monitor: "+violations);
    }

    // F03: a callback may hand work to another thread that needs the client monitor, and wait for it
    private static void crossThreadReentry() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);
            AtomicBoolean reentered=new AtomicBoolean(), timedOut=new AtomicBoolean();
            rig.client.clearPings(r -> {
                Thread other=new Thread(() -> { rig.client.disconnect(); reentered.set(true); },"reentrant");
                other.setDaemon(true); other.start();
                try { other.join(3000); } catch(InterruptedException ignored) { }
                if(other.isAlive()) timedOut.set(true);
            });
            rig.sample.set(Rig.sample("minecraft:the_nether")); rig.client.sample(rig.sample.get());   // cancels it; callback fires in this call
            check(reentered.get() && !timedOut.get(),"cross-thread reentry from a callback cannot deadlock");
            relay.sessionGate.countDown();
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {                       // same, but the callback runs on the worker thread
            rig.connect(relay); rig.awaitConnected();
            AtomicBoolean done=new AtomicBoolean(), stuck=new AtomicBoolean();
            rig.client.clearPings(r -> {
                Thread other=new Thread(() -> { rig.client.sample(rig.sample.get()); rig.client.ping(new Position(1,2,3),"HELP",List.of("MEMBER")); done.set(true); });
                other.setDaemon(true); other.start();
                try { other.join(3000); } catch(InterruptedException ignored) { }
                if(other.isAlive()) stuck.set(true);
            });
            await(done::get,"worker-thread callback handed work to another thread");
            check(!stuck.get(),"worker thread not blocked by its own callback");
        }
    }

    // F03: a rejecting executor keeps terminal outcomes; nothing runs inline
    private static void executorRejectionKeepsOutcomes() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);
            rig.client.setCallbackExecutor(task -> { throw new RejectedExecutionException("closed"); });
            Obs obs=new Obs(); LinkAction a=rig.client.clearPings(obs);
            check(rig.client.cancel(a),"cancelled");
            check(a.result().outcome()==CANCELLED && obs.count()==0,"outcome stored; observer not run inline");
            rig.client.setCallbackExecutor(Runnable::run);
            check(obs.count()==1,"notification delivered once an executor accepts");
            relay.sessionGate.countDown();
        }
    }

    // F03: deferred executor, with shutdown and cancellation while notifications are still pending
    private static void deferredExecutorAndShutdown() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);
            List<Runnable> deferred=Collections.synchronizedList(new ArrayList<>());
            rig.client.setCallbackExecutor(deferred::add);
            Obs a=new Obs(), b=new Obs();
            LinkAction x=rig.client.clearPings(a), y=rig.client.removeMember(OTHER,b);
            rig.client.cancel(x);
            rig.client.close();
            relay.sessionGate.countDown();
            check(a.count()==0 && b.count()==0 && deferred.size()>=2,"notifications pending, none delivered yet");
            check(x.result().outcome()==CANCELLED && y.result().outcome()==CANCELLED && y.result().code().equals("shutdown"),"outcomes stored before notification");
            for(Runnable r:new ArrayList<>(deferred)) r.run();
            check(a.count()==1 && b.count()==1,"each observer notified exactly once after shutdown");
            for(Runnable r:new ArrayList<>(deferred)) r.run();
            check(a.count()==1 && b.count()==1,"re-running delivery does not duplicate");
        }
    }

    // F07: replaceable single observer
    private static void observerContract() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);
            Obs first=new Obs(), second=new Obs();
            LinkAction a=rig.client.clearPings(first);
            a.observe(second);                                         // replacement
            rig.client.cancel(a);
            check(first.count()==0 && second.count()==1,"replacement observer is the only one notified");
            Obs afterwards=new Obs(); a.observe(afterwards); Thread.sleep(100);
            check(afterwards.count()==0 && a.result().outcome()==CANCELLED,"no second notification; stored result still retrievable");
            // detach before completion keeps the result and suppresses the call
            Obs gone=new Obs(); LinkAction b=rig.client.clearPings(null); LinkAction.Subscription s=b.observe(gone); s.detach(); rig.client.cancel(b);
            check(gone.count()==0 && b.result().outcome()==CANCELLED,"detached observer not called; result kept");
            Obs viaStale=new Obs(); LinkAction c=rig.client.clearPings(null); LinkAction.Subscription stale=c.observe(new Obs()); c.observe(viaStale); stale.detach(); rig.client.cancel(c);
            check(viaStale.count()==1,"detaching a replaced observer does not detach its replacement");
            // late attachment
            LinkAction d=rig.client.clearPings(null); rig.client.cancel(d);
            Obs late=new Obs(); d.observe(late); check(late.count()==1,"late attachment receives the stored result once");
            // a throwing observer counts as notified and does not affect the action, the worker or credential completion
            AtomicInteger thrown=new AtomicInteger();
            LinkAction e=rig.client.clearPings(r -> { thrown.incrementAndGet(); throw new IllegalStateException("boom"); });
            rig.client.cancel(e);
            check(thrown.get()==1 && e.result().outcome()==CANCELLED,"throwing observer contained");
            e.observe(r -> thrown.incrementAndGet()); check(thrown.get()==1,"no retry after a throwing observer");
            relay.sessionGate.countDown();
        }
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            AtomicReference<LinkClient.Handoff> saved=new AtomicReference<>();
            rig.client.setCredentialSink(r -> { saved.set(LinkClient.Handoff.SAVED); return LinkClient.Handoff.SAVED; });
            rig.connect(relay); rig.awaitConnected();
            LinkAction a=rig.client.rotateToken(r -> { throw new IllegalStateException("observer failure"); }); drain(a);
            check(saved.get()==LinkClient.Handoff.SAVED && a.result().handoff()==LinkClient.Handoff.SAVED,"credential completion does not depend on observer success");
        }
    }

    // cancellation versus completion: every action has its own request path, so the relay's request log is the
    // transmission evidence: CANCELLED <=> never sent, and a sent mutation can never end as CANCELLED
    private static void cancellationRace() throws Exception {
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            rig.connect(relay); rig.awaitConnected();
            ExecutorService pool=Executors.newFixedThreadPool(2);
            int cancelled=0, sent=0;
            try {
                for(int i=0;i<40;i++) {
                    String member=String.format("00000000-0000-0000-0000-%012d",100+i); String route="DELETE /v1/members/"+member;
                    Obs obs=new Obs(); LinkAction a=rig.client.removeMember(member,obs);
                    if(i%2==0) Thread.sleep(i%8);                                // vary the interleaving with the worker cycle
                    Future<Boolean> canceller=pool.submit(() -> rig.client.cancel(a));
                    boolean won=canceller.get(5,TimeUnit.SECONDS); drain(a);
                    LinkAction.Outcome r=a.result().outcome(); int hits=relay.hits(route);
                    check(r==CANCELLED || r==SUCCESS,"only CANCELLED or SUCCESS is possible (round "+i+": "+r+")");
                    check(obs.count()==1 && a.result().actionId()==a.id,"one notification, one outcome (round "+i+")");
                    check((r==CANCELLED)==(hits==0),"relay saw the mutation exactly when it was not cancelled (round "+i+": "+r+", hits="+hits+")");
                    check(hits<=1 && won==(r==CANCELLED),"cancel() result agrees with the outcome and nothing was sent twice (round "+i+")");
                    check(r!=CANCELLED || !a.result().transmitted(),"CANCELLED never claims transmission (round "+i+")");
                    if(r==CANCELLED) cancelled++; else sent++;
                }
            } finally { pool.shutdownNow(); }
            check(cancelled+sent==40,"all 40 rounds accounted for ("+cancelled+" cancelled, "+sent+" sent)");
        }
    }

    // shutdown while a provisioning action is queued behind the worker, and while it is transmitted
    private static void shutdownWithProvisioning() throws Exception {
        try(Relay relay=new Relay()) {
            Rig rig=new Rig(); relay.sessionGate=new CountDownLatch(1);
            rig.connect(relay);                                         // worker blocks inside GET /v1/session
            await(() -> relay.hits("GET /v1/session")>0,"worker busy");
            Obs obs=new Obs(); LinkAction p=rig.client.provision(relay.url().toString(),token("gli_",'1'),"N","",obs);
            rig.client.close(); relay.sessionGate.countDown();
            await(() -> obs.count()==1,"queued provisioning completes at shutdown");
            check(p.result().outcome()==CANCELLED && p.result().code().equals("shutdown") && !p.result().transmitted(),"queued provisioning cancelled, never sent");
            check(relay.hits("POST /v1/join")==0 && rig.client.unresolvedReceipts().isEmpty(),"nothing sent, nothing owned");
            rig.feed.shutdownNow();
        }
        try(Relay relay=new Relay()) {
            Rig rig=new Rig();
            relay.routes.put("POST /v1/join",Relay.delay(500,"{\"token\":\""+NEW_KEY+"\"}"));
            Obs obs=new Obs(); LinkAction p=rig.client.provision(relay.url().toString(),token("gli_",'1'),"N","",obs);
            await(() -> relay.hits("POST /v1/join")>0,"provisioning in flight");
            rig.client.close();
            await(() -> obs.count()==1,"transmitted provisioning still completes");
            check(p.result().outcome()==SUCCESS || p.result().outcome()==UNKNOWN,"never silently dropped");
            if(p.result().outcome()==SUCCESS) check(rig.client.unresolvedReceipts().size()==1,"received key owned despite shutdown");
            rig.feed.shutdownNow();
        }
    }

    // presentation tickets: screen closure, confirmation-dialog transitions and screen replacement
    private static void presentationTickets() throws Exception {
        List<String> ui=new ArrayList<>();
        LinkPresentation screenA=new LinkPresentation(), screenB=new LinkPresentation();
        LinkAction.Result done=new LinkAction.Result(1,LinkAction.Type.SET_ROLE,SUCCESS,null,200,"",true,null);
        var first=screenA.watch(r -> ui.add("A1")); var second=screenA.watch(r -> ui.add("A2"));
        first.accept(done); check(ui.isEmpty(),"re-watching makes the earlier observer inert");
        second.accept(done); second.accept(done); check(ui.equals(List.of("A2")),"a ticket fires once");
        var dialog=screenA.watch(r -> ui.add("A3"));
        screenA.revoke();                                              // confirmation dialog or close: removed()
        dialog.accept(done); check(ui.equals(List.of("A2")),"revoked ticket is inert");
        var again=screenA.watch(r -> ui.add("A4"));                    // dialog closed, screen reinitialised, new action
        check(screenA.watching(),"fresh ticket after a dialog transition");
        var replacementWatch=screenB.watch(r -> ui.add("B1"));
        screenA.revoke();                                              // screen replaced
        again.accept(done); check(ui.equals(List.of("A2")),"replaced screen's late callback is inert");
        replacementWatch.accept(done); check(ui.equals(List.of("A2","B1")),"replacement screen unaffected by the old one");
        // end to end: the action still holds its result when its screen is gone
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("PUT /v1/members/"+OTHER+"/role",Relay.delay(300,"{}"));
            rig.connect(relay); rig.awaitConnected();
            LinkPresentation screen=new LinkPresentation(); AtomicInteger touched=new AtomicInteger();
            LinkAction a=rig.client.setRole(OTHER,"OFFICER",screen.watch(r -> touched.incrementAndGet()));
            screen.revoke(); drain(a);
            check(touched.get()==0 && a.result().outcome()==SUCCESS,"closed screen untouched; result kept");
        }
    }

    // F04: transport phases, using a real HttpClient against the synthetic relay
    private static void transportPhases() throws Exception {
        Relay dead=new Relay(); var gone=dead.url(); dead.close();
        try(LinkHttp http=new LinkHttp()) {
            try { http.request(gone,MEMBER_KEY,"POST","/v1/me/token",new JsonObject()); check(false,"connection refused expected"); }
            catch(Exception e) {
                check(e instanceof LinkHttp.NotSent && LinkError.classify(e,true).outcome()==FAILED && !LinkError.classify(e,true).delivered(),"connection-establishment failure is explicit pre-dispatch evidence");
            }
            try { http.request(gone,"bad\nvalue","POST","/v1/me/token",new JsonObject()); check(false,"bad header expected"); }
            catch(Exception e) { check(e instanceof LinkHttp.NotSent && LinkError.classify(e,false).outcome()==FAILED,"request that cannot be built is pre-dispatch"); }
            JsonObject big=new JsonObject(); big.addProperty("x","y".repeat(20000));
            try { http.request(gone,MEMBER_KEY,"POST","/v1/x",big); check(false,"oversize expected"); }
            catch(Exception e) { check(e instanceof LinkHttp.Failure f && !f.delivered && LinkError.classify(e,false).outcome()==REJECTED,"oversize body refused locally"); }
        }
        try(Relay relay=new Relay(); LinkHttp http=new LinkHttp()) {
            relay.routes.put("POST /v1/lost",Relay.drop());
            relay.routes.put("POST /v1/slow",Relay.delay(5000,"{}"));
            relay.routes.put("POST /v1/garbled",e -> Relay.send(e,200,"<html>"));
            relay.routes.put("POST /v1/huge",e -> { byte[] b=new byte[70000]; Arrays.fill(b,(byte)'a'); e.sendResponseHeaders(200,b.length); e.getResponseBody().write(b); e.close(); });
            for(String path:List.of("/v1/lost","/v1/slow","/v1/garbled","/v1/huge")) {
                for(boolean credential:new boolean[]{false,true}) {
                    try { http.request(relay.url(),MEMBER_KEY,"POST",path,new JsonObject()); check(false,path+" should fail"); }
                    catch(Exception e) {
                        var c=LinkError.classify(e,credential);
                        check(c.delivered() && c.outcome()==UNKNOWN,path+" after possible commitment is UNKNOWN ("+e.getClass().getSimpleName()+")");
                        check(!credential || c.kind()==LinkError.Kind.UNCERTAIN_CREDENTIAL,path+" credential uncertainty");
                    }
                }
                check(relay.hits("POST "+path)>=1,path+" reached the relay");
            }
            // interrupted transmitted mutation
            relay.routes.put("POST /v1/hang",Relay.delay(3000,"{}"));
            AtomicReference<Exception> caught=new AtomicReference<>();
            Thread t=new Thread(() -> { try { http.request(relay.url(),MEMBER_KEY,"POST","/v1/hang",new JsonObject()); } catch(Exception e) { caught.set(e); } });
            t.start(); await(() -> relay.hits("POST /v1/hang")>0,"request transmitted"); t.interrupt(); t.join(5000);
            check(caught.get() instanceof InterruptedException && LinkError.classify(caught.get(),false).outcome()==UNKNOWN,"interrupted transmitted mutation is UNKNOWN");
            // never retried automatically
            check(relay.hits("POST /v1/lost")==2 && relay.hits("POST /v1/hang")==1,"no automatic retry of possibly committed requests");
        }
        // end to end: a lost mutation is UNKNOWN and is not sent twice
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("DELETE /v1/members/"+OTHER,Relay.drop());
            rig.connect(relay); rig.awaitConnected();
            LinkAction a=rig.client.removeMember(OTHER,null); drain(a);
            check(a.result().outcome()==UNKNOWN,"lost response through the client is UNKNOWN");
            Thread.sleep(2500);
            check(relay.hits("DELETE /v1/members/"+OTHER)==1,"client never retries the mutation");
        }
    }

    // F06: relay error semantics end to end
    private static void relayErrorSemantics() throws Exception {
        // known action-local errors keep the session
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("PUT /v1/members/"+OTHER+"/role",Relay.status(400,"invalid_role"));
            relay.routes.put("POST /v1/pings",Relay.status(409,"publish_context_first"));
            rig.connect(relay); rig.awaitConnected();
            int sessions=relay.hits("GET /v1/session");
            LinkAction a=rig.client.setRole(OTHER,"OFFICER",null); drain(a);
            check(a.result().outcome()==REJECTED && rig.client.view().members().size()==2,"validation rejection keeps session and roster");
            LinkAction p=rig.client.ping(new Position(1,2,3),"HELP",List.of("MEMBER")); drain(p);
            check(p.result().outcome()==FAILED && p.result().error()==LinkError.Kind.CONTEXT_REQUIRED,"publish_context_first is its own kind");
            check(rig.client.requested() && relay.hits("GET /v1/session")==sessions,"publish_context_first keeps the session");
            await(() -> relay.hits("PUT /v1/me/status")>=3 && rig.client.view().members().size()==2,"context republished and roster refreshed afterwards");
        }
        // everything unknown or relay-wide stays conservative: connection torn down with backoff
        record Case(String route,int status,String code) { }
        for(Case c:List.of(new Case("DELETE /v1/me/pings",429,"rate_limited"),new Case("DELETE /v1/me/pings",429,"surprise"),
                new Case("DELETE /v1/me/pings",409,"surprise"),new Case("DELETE /v1/me/pings",403,"surprise"),new Case("DELETE /v1/me/pings",400,"invalid_store"))) {
            try(Relay relay=new Relay(); Rig rig=new Rig()) {
                relay.routes.put(c.route(),Relay.status(c.status(),c.code()));
                rig.connect(relay); rig.awaitConnected();
                LinkAction a=rig.client.clearPings(null); drain(a);
                await(() -> rig.client.status().startsWith("Link unavailable"),"conservative teardown for "+c);
                check(rig.client.view().members().isEmpty(),"data cleared for "+c);
            }
        }
        // malformed error bodies and statuses
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("DELETE /v1/me/pings",e -> Relay.send(e,403,"<html>proxy says no</html>"));
            rig.connect(relay); rig.awaitConnected();
            LinkAction a=rig.client.clearPings(null); drain(a);
            check(a.result().outcome()==UNKNOWN && a.result().code().isEmpty(),"malformed error body is not trusted as action-local");
        }
        // stale sequence and refresh_session keep their behavior
        for(String code:List.of("stale_sequence","refresh_session")) try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("DELETE /v1/me/pings",Relay.status(409,code));
            rig.connect(relay); rig.awaitConnected(); int sessions=relay.hits("GET /v1/session");
            LinkAction a=rig.client.clearPings(null); drain(a);
            check(a.result().error()==LinkError.Kind.SESSION_REFRESH && rig.client.requested(),code+" refreshes the session without disconnecting");
            relay.routes.remove("DELETE /v1/me/pings");
            await(() -> relay.hits("GET /v1/session")>sessions,code+" new session established");
        }
        // known action-local rate limit keeps the connection; authentication keeps its behavior
        try(Relay relay=new Relay(); Rig rig=new Rig()) {
            relay.routes.put("POST /v1/invites",Relay.status(429,"too_many_invites"));
            rig.connect(relay); rig.awaitConnected();
            LinkAction a=rig.client.invite(null); drain(a);
            check(a.result().outcome()==REJECTED && rig.client.status().startsWith("Connected"),"known action-local 429 keeps the connection");
        }
    }
}
