package dev.gumiho.link;

import com.google.gson.*;
import java.net.URI;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.Consumer;
import static dev.gumiho.link.LinkData.*;

/** All HTTP is serialized on one daemon worker. The game thread supplies ONLY its own sample. */
public final class LinkClient implements AutoCloseable {
    private record Intent(URI endpoint,String token,Sharing sharing,Context context,long revision) {
        @Override public String toString() { return "LinkIntent[redacted]"; }
    }
    /** A relay-issued credential owned by the client until a sink persists it; never printed. */
    public record Receipt(long actionId,LinkAction.Type type,URI endpoint,String token,String previousToken) {
        @Override public String toString() { return "LinkReceipt[#"+actionId+" "+type+", credential redacted]"; }
    }
    /** Persists a received credential through the existing private-settings path. Called on the callback executor. */
    public interface CredentialSink { boolean accept(Receipt receipt); }
    static final long QUEUE_TTL_NANOS=15_000_000_000L;
    private static final int MAX_UNCLAIMED=4;
    private final ScheduledExecutorService worker=Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t=new Thread(r,"GUMIHO-Link"); t.setDaemon(true); return t;
    });
    private final ArrayBlockingQueue<LinkAction> commands=new ArrayBlockingQueue<>(8);
    private final ConcurrentLinkedQueue<Runnable> outbox=new ConcurrentLinkedQueue<>();
    private final ArrayDeque<Receipt> unclaimed=new ArrayDeque<>();
    private final java.util.concurrent.atomic.AtomicLong ids=new java.util.concurrent.atomic.AtomicLong();
    private volatile Executor callbackExecutor=Runnable::run;
    private volatile CredentialSink sink;
    private volatile boolean closed;
    private long contextGeneration;
    private LinkAction inFlight;
    private volatile Intent desired;
    private volatile Sample sample=Sample.empty();
    private volatile long sampledAt;
    private volatile View view=View.empty();
    private volatile Identity identity;
    private volatile String actionStatus="";
    private volatile String status="Disconnected | 연결 안 됨";
    private long revision;
    private boolean started;
    // Worker-only state; never read by Minecraft rendering.
    private LinkHttp http;
    private Intent active;
    private String epoch,team;
    private long sequence;
    private int failures;
    private long retryAt;
    /** Callbacks (observers and the credential sink) run here, never under a lifecycle lock. Default: caller thread. */
    public void setCallbackExecutor(Executor executor) { callbackExecutor=Objects.requireNonNull(executor); }
    public void setCredentialSink(CredentialSink next) { sink=next; }
    /** In-memory only: credentials received but not yet accepted by a sink. Not a persistence mechanism (RH-03). */
    public List<Receipt> unclaimedCredentials() { synchronized(unclaimed) { return List.copyOf(unclaimed); } }
    public void forgetUnclaimed(long actionId) { synchronized(unclaimed) { unclaimed.removeIf(r -> r.actionId()==actionId); } }
    public synchronized void connect(String endpoint,String token,Sharing sharing) {
        try {
            desired=new Intent(LinkData.endpoint(endpoint),LinkData.token(token,"gl1_"),sharing,sample.context(),++revision);
            ++contextGeneration; clear("connection_changed"); status="Connecting | 연결 중"; start();
        } finally { flush(); }
    }
    public void disconnect() { disconnect("disconnected"); }
    private synchronized void disconnect(String reason) {
        try { desired=null; ++revision; clear(reason); status="Disconnected | 연결 안 됨"; }
        finally { flush(); }
    }
    public synchronized void sample(Sample next) {
        try {
            sample=next; sampledAt=System.nanoTime();
            Intent d=desired;
            if(d!=null && !Objects.equals(d.context,next.context())) {
                desired=new Intent(d.endpoint,d.token,d.sharing,next.context(),++revision); ++contextGeneration;
                clear("context_changed"); status="World changed; refreshing | 갱신 중";
            }
        } finally { flush(); }
    }
    public boolean requested() { return desired!=null; }
    public String status() { return status; }
    public String actionStatus() { return actionStatus; }
    public Identity identity() { return identity; }
    public View view() { return view.fresh(System.nanoTime()); }
    /** Clears presentation state and cancels every queued (never transmitted) action. Caller flushes after unlocking. */
    private void clear(String reason) { view=View.empty(); identity=null; cancelQueued(reason); }
    private void cancelQueued(String reason) {
        LinkAction a;
        while((a=commands.poll())!=null) {
            LinkAction queued=a;
            if(queued.finishIfQueued(result(queued,LinkAction.Outcome.CANCELLED,LinkError.Kind.LOCAL,0,reason,false,null))) enqueueDelivery(queued);
        }
    }
    /** Cancel an action that has not been transmitted. Returns false if it already left the queue. */
    public boolean cancel(LinkAction action) {
        boolean done=commands.remove(action) | action.queued();
        boolean ended=done && action.finishIfQueued(result(action,LinkAction.Outcome.CANCELLED,LinkError.Kind.LOCAL,0,"cancelled",false,null));
        if(ended) enqueueDelivery(action);
        flush(); return ended;
    }
    private LinkAction.Result result(LinkAction a,LinkAction.Outcome outcome,LinkError.Kind kind,int status,String code,
                                     boolean transmitted,JsonObject answer) {
        return new LinkAction.Result(a.id,a.type,outcome,kind,status,code,transmitted,answer);
    }
    private void terminate(LinkAction a,LinkAction.Result r) { if(a.finish(r)) enqueueDelivery(a); }
    private void enqueueDelivery(LinkAction a) { outbox.add(() -> deliver(a)); }
    /** Runs on the callback executor: credential completion first, then the (optional) presentation observer. */
    private void deliver(LinkAction a) {
        LinkAction.Result r=a.result();
        Receipt receipt=a.claimReceipt();
        if(receipt!=null) {
            boolean handled=false; CredentialSink s=sink;
            if(s!=null) { try { handled=s.accept(receipt); } catch(RuntimeException ignored) { } }
            a.sinkHandled(handled);
            if(handled) forgetUnclaimed(receipt.actionId());
        }
        a.notifyObserver(a.sinkHandled() ? r.withoutAnswer() : r);
    }
    /** Dispatch pending completions. Must only be called while holding no lifecycle lock. */
    private void flush() {
        Runnable task;
        while((task=outbox.poll())!=null) {
            Runnable next=task;
            try { callbackExecutor.execute(next); }
            catch(RuntimeException rejected) { try { next.run(); } catch(RuntimeException ignored) { } }
        }
    }
    private void start() { if(!started) { started=true; worker.scheduleWithFixedDelay(this::cycle,0,1000,TimeUnit.MILLISECONDS); } }
    private JsonObject call(Intent d,String method,String path,JsonObject body) throws Exception {
        if(http==null) http=new LinkHttp();
        return http.request(d.endpoint,d.token,method,path,body);
    }
    private JsonObject sequenceBody() {
        JsonObject b=new JsonObject(); b.addProperty("epoch",epoch); b.addProperty("sequence",sequence++); return b;
    }
    private void retire() {
        if(active!=null && epoch!=null) {
            try { call(active,"POST","/v1/me/disconnect",sequenceBody()); } catch(Exception ignored) { }
        }
        active=null; epoch=null;
    }
    private void expireQueued() {
        long now=System.nanoTime();
        for(LinkAction a:commands) if(now-a.createdAt>QUEUE_TTL_NANOS && commands.remove(a)
                && a.finishIfQueued(result(a,LinkAction.Outcome.FAILED,LinkError.Kind.UNAVAILABLE,0,"queue_timeout",false,null)))
            enqueueDelivery(a);
    }
    private void cycle() {
        Intent d=desired;
        try {
            expireQueued();
            if(d!=active) { retire(); active=d; failures=0; retryAt=0; }
            if(d==null || System.nanoTime()<retryAt) return;
            if(System.nanoTime()-sampledAt>2000000000L) {
                retire(); synchronized(this) { if(desired==d) { clear("game_data_paused"); status="Game data paused; sharing suspended"; } } return;
            }
            if(epoch==null) {
                JsonObject s=call(d,"GET","/v1/session",null);
                if(s.get("protocol").getAsInt()!=1 || s.get("liveTtlMs").getAsInt()!=5000) throw new IllegalArgumentException();
                epoch=s.get("epoch").getAsString(); UUID.fromString(epoch);
                sequence=s.get("nextSequence").getAsLong();
                if(sequence<1 || sequence>9007199254740000L) throw new IllegalArgumentException();
                team=text(s.getAsJsonObject("team"),"name");
                identity=LinkData.identity(s.getAsJsonObject("self"));
            }
            Sample own=sample;
            if(d!=desired || !Objects.equals(d.context,own.context())) return;
            JsonObject b=sequenceBody(); b.add("context",JSON.toJsonTree(d.context)); b.add("sharing",JSON.toJsonTree(d.sharing));
            if(d.context!=null) {
                if(!d.sharing.locationRoles().isEmpty()) b.add("location",JSON.toJsonTree(own.location()));
                if(!d.sharing.statsRoles().isEmpty()) b.add("stats",JSON.toJsonTree(own.stats()));
            }
            call(d,"PUT","/v1/me/status",b);
            if(d!=desired) return;
            LinkAction action=commands.poll();
            if(action!=null) {
                if(action.owner!=d || d!=desired) {
                    if(action.finishIfQueued(result(action,LinkAction.Outcome.CANCELLED,LinkError.Kind.LOCAL,0,"connection_changed",false,null))) enqueueDelivery(action);
                } else if(action.markTransmitted()) {
                    inFlight=action;
                    JsonObject body=action.body;
                    if(action.path.equals("/v1/pings")) { body.addProperty("epoch",epoch); body.add("context",JSON.toJsonTree(d.context)); }
                    JsonObject answer=null; LinkError.Classified failure=null; Exception cause=null;
                    try { answer=call(d,action.method,action.path,body); }
                    catch(Exception error) { cause=error; failure=LinkError.classify(error,action.type.credentialBearing); }
                    if(failure!=null) {
                        LinkAction.Result r=result(action,failure.outcome(),failure.kind(),failure.status(),failure.code(),failure.delivered(),null);
                        terminate(action,r); inFlight=null;
                        synchronized(this) { if(desired==d) actionStatus=r.message(); }
                        if(failure.kind()==LinkError.Kind.SESSION_REFRESH) { epoch=null; return; }
                        if(!failure.preservesConnection()) throw cause;
                        // Action-local rejection: the session, roster and backoff state stay valid.
                    } else {
                        boolean ok=complete(d,action,answer); inFlight=null;
                        if(!ok) throw new LinkHttp.Malformed();
                        if(action.refreshSession || action.type==LinkAction.Type.ROTATE_TOKEN) {
                            synchronized(this) { if(desired==d) { epoch=null; view=View.empty(); identity=null; } }
                            return;
                        }
                    }
                }
            }
            long start=System.nanoTime();
            View next=snapshot(call(d,"GET","/v1/snapshot",null),epoch,team,start);
            synchronized(this) {
                if(desired==d) { view=next; status=d.context==null ? "Connected; no multiplayer world | 연결됨" : "Connected | 연결됨"; failures=0; }
            }
        } catch(Exception e) {
            synchronized(this) {
                if(desired==d) {
                    clear("connection_reset");
                    if(e instanceof LinkHttp.Failure f && f.status==401) { desired=null; status="Credential rejected; reconnect | 인증 실패"; }
                    else {
                        int seconds=Math.min(30,1<<Math.min(5,failures++));
                        retryAt=System.nanoTime()+seconds*1000000000L;
                        status="Link unavailable; data cleared | 연결 확인";
                        if(e instanceof LinkHttp.Failure f && f.status==409) epoch=null;
                    }
                }
            }
        } finally {
            LinkAction stranded=inFlight;
            if(stranded!=null) {
                inFlight=null;
                terminate(stranded,result(stranded,LinkAction.Outcome.UNKNOWN,stranded.type.credentialBearing?LinkError.Kind.UNCERTAIN_CREDENTIAL:LinkError.Kind.UNKNOWN,0,"interrupted",true,null));
            }
            flush();
        }
    }
    /** Validates a 2xx answer and ends the action as SUCCESS, or as UNKNOWN when it cannot be understood. */
    private boolean complete(Intent d,LinkAction a,JsonObject answer) {
        try {
            String prefix=switch(a.type) { case ROTATE_TOKEN,PROVISION -> "gl1_"; case INVITE -> "gli_"; default -> null; };
            if(prefix!=null) {
                String value=token(answer.get("token").getAsString(),prefix);
                if(a.type.credentialBearing) {
                    Receipt receipt=new Receipt(a.id,a.type,a.endpoint,value,a.previousToken);
                    a.receipt(receipt);
                    synchronized(unclaimed) { unclaimed.addLast(receipt); while(unclaimed.size()>MAX_UNCLAIMED) unclaimed.removeFirst(); }
                    if(a.type==LinkAction.Type.ROTATE_TOKEN) rebind(a.previousToken,value);
                }
            }
            LinkAction.Result r=result(a,LinkAction.Outcome.SUCCESS,null,200,"",true,answer);
            terminate(a,r);
            synchronized(this) { if(d!=null && desired==d) actionStatus=r.message(); }
            return true;
        } catch(RuntimeException malformed) {
            LinkError.Classified c=LinkError.classify(new LinkHttp.Malformed(),a.type.credentialBearing);
            terminate(a,result(a,c.outcome(),c.kind(),0,"",true,null));
            return false;
        }
    }
    /** After a successful rotation an already-requested connection continues with the new key; explicit disconnect wins. */
    private synchronized void rebind(String oldToken,String newToken) {
        Intent current=desired;
        if(current!=null && current.token.equals(oldToken))
            desired=new Intent(current.endpoint,newToken,current.sharing,current.context,++revision);
    }
    private LinkAction newAction(LinkAction.Type type,Intent d,String binding,String method,String path,JsonObject body,boolean refresh,URI endpoint) {
        LinkAction a=new LinkAction(ids.incrementAndGet(),type,d==null?revision:d.revision,contextGeneration,binding,d,
                method,path,body,refresh,System.nanoTime(),d!=null?d.endpoint:endpoint,d!=null && type==LinkAction.Type.ROTATE_TOKEN?d.token:null);
        a.redeliverHook(() -> { enqueueDelivery(a); flush(); });
        return a;
    }
    private void rejectLocal(LinkAction a,String code) {
        a.admitted=false;
        terminate(a,result(a,LinkAction.Outcome.REJECTED,LinkError.Kind.LOCAL,0,code,false,null));
    }
    private LinkAction submit(LinkAction.Type type,String method,String path,JsonObject body,boolean refresh,
                              Consumer<LinkAction.Result> observer,String queuedStatus) {
        LinkAction a;
        synchronized(this) {
            Intent d=desired;
            a=newAction(type,d,"gl1_",method,path,body,refresh,null);
            if(observer!=null) a.observe(observer);
            if(closed) rejectLocal(a,"closed");
            else if(d==null) rejectLocal(a,"not_connected");
            else if(!commands.offer(a)) rejectLocal(a,"queue_full");
            else actionStatus=queuedStatus;
            if(!a.admitted()) actionStatus=a.result().message();
        }
        flush(); return a;
    }
    public LinkAction ping(Position position,String kind,List<String> audience) { return ping(position,kind,audience,null); }
    public LinkAction ping(Position position,String kind,List<String> audience,Consumer<LinkAction.Result> observer) {
        Intent d=desired;
        if(d==null || d.context==null || !KINDS.contains(kind) || audience.isEmpty()) {
            LinkAction a;
            synchronized(this) { a=newAction(LinkAction.Type.PING,d,"gl1_","POST","/v1/pings",null,false,null); if(observer!=null) a.observe(observer); rejectLocal(a,"not_connected"); }
            flush(); return a;
        }
        JsonObject b=new JsonObject(); b.add("position",JSON.toJsonTree(position)); b.addProperty("kind",kind);
        b.add("audienceRoles",JSON.toJsonTree(roles(audience)));
        return submit(LinkAction.Type.PING,"POST","/v1/pings",b,false,observer,"Ping queued | 핑 대기");
    }
    public LinkAction clearPings(Consumer<LinkAction.Result> observer) {
        return submit(LinkAction.Type.CLEAR_PINGS,"DELETE","/v1/me/pings",null,false,observer,"Clear queued | 삭제 대기");
    }
    public LinkAction invite(Consumer<LinkAction.Result> observer) {
        return submit(LinkAction.Type.INVITE,"POST","/v1/invites",new JsonObject(),false,observer,"Requesting invite | 초대 요청");
    }
    public LinkAction setRole(String memberId,String role,Consumer<LinkAction.Result> observer) {
        JsonObject body=new JsonObject(); body.addProperty("role",role);
        return submit(LinkAction.Type.SET_ROLE,"PUT","/v1/members/"+memberId+"/role",body,false,observer,"Management action queued | 관리 작업 대기");
    }
    public LinkAction removeMember(String memberId,Consumer<LinkAction.Result> observer) {
        return submit(LinkAction.Type.REMOVE_MEMBER,"DELETE","/v1/members/"+memberId,null,false,observer,"Management action queued | 관리 작업 대기");
    }
    public LinkAction rotateToken(Consumer<LinkAction.Result> observer) {
        return submit(LinkAction.Type.ROTATE_TOKEN,"POST","/v1/me/token",new JsonObject(),false,observer,"Management action queued | 관리 작업 대기");
    }
    public LinkAction transferFounder(String memberId,Consumer<LinkAction.Result> observer) {
        JsonObject body=new JsonObject(); body.addProperty("memberId",memberId);
        body.addProperty("confirmation","TRANSFER_FOUNDER");
        return submit(LinkAction.Type.TRANSFER_FOUNDER,"PUT","/v1/team/founder",body,true,observer,"Management action queued | 관리 작업 대기");
    }
    /**
     * Convenience for callers without a credential sink (tests): completes with the credential only when no sink
     * accepted it. Provisioning is explicit, returns a member credential, and NEVER connects or shares automatically.
     */
    public CompletableFuture<String> provision(String endpoint,String credential,String displayName,String teamName) {
        CompletableFuture<String> result=new CompletableFuture<>();
        provision(endpoint,credential,displayName,teamName,r -> {
            if(r.answer()!=null) result.complete(r.answer().get("token").getAsString());
            else result.completeExceptionally(new IllegalStateException(r.message()));
        });
        return result;
    }
    /**
     * The received credential is handed to the credential sink regardless of which screen, connection revision or
     * context exists when the response arrives. (An observer only receives the secret when no sink accepted it.)
     */
    public LinkAction provision(String endpoint,String credential,String displayName,String teamName,Consumer<LinkAction.Result> observer) {
        URI uri=LinkData.endpoint(endpoint);
        boolean create=credential.startsWith("glb_"); token(credential,create?"glb_":"gli_");
        disconnect();
        LinkAction a;
        synchronized(this) {
            a=newAction(LinkAction.Type.PROVISION,null,create?"glb_":"gli_",create?"POST":"POST",create?"/v1/teams":"/v1/join",null,false,uri);
            if(observer!=null) a.observe(observer);
            if(closed) rejectLocal(a,"closed"); else start();
        }
        if(a.admitted()) {
            try {
                worker.execute(() -> {
                    try {
                        if(!a.markTransmitted()) return;
                        inFlight=a;
                        retire(); JsonObject b=new JsonObject(); b.addProperty("displayName",displayName);
                        if(create) b.addProperty("teamName",teamName);
                        if(http==null) http=new LinkHttp();
                        JsonObject answer=null;
                        try { answer=http.request(uri,credential,"POST",create?"/v1/teams":"/v1/join",b); }
                        catch(Exception error) {
                            LinkError.Classified c=LinkError.classify(error,true);
                            terminate(a,result(a,c.outcome(),c.kind(),c.status(),c.code(),c.delivered(),null));
                        }
                        if(answer!=null) complete(null,a,answer);
                    } finally {
                        inFlight=null; flush();
                    }
                });
            } catch(RejectedExecutionException closedWorker) { synchronized(this) { rejectLocal(a,"closed"); } }
        }
        flush(); return a;
    }
    public void close() {
        closed=true; disconnect("shutdown");
        try {
            worker.execute(() -> {
                try {
                    retire(); cancelQueued("shutdown");
                    LinkAction f=inFlight;
                    if(f!=null) terminate(f,result(f,LinkAction.Outcome.UNKNOWN,f.type.credentialBearing?LinkError.Kind.UNCERTAIN_CREDENTIAL:LinkError.Kind.UNKNOWN,0,"shutdown",true,null));
                    if(http!=null) http.close();
                } finally { flush(); }
            });
        } catch(RejectedExecutionException alreadyClosed) { cancelQueued("shutdown"); }
        worker.shutdown(); flush();
    }
}
