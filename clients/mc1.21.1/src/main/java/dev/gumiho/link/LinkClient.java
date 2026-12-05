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
    /**
     * What became of a received credential. Only SAVED releases the client's ownership; every other state keeps the receipt
     * in the in-memory ledger (not a durable store, see RH-03) until the owner resolves or releases it.
     */
    public enum Handoff {
        /** Received, not yet handed to a sink (no sink/executor yet, or the executor rejected the task). */
        PENDING,
        /** The sink confirmed the credential is persisted. Ownership released. */
        SAVED,
        /** Persistence confirmed NOT to have happened. Recovery required. */
        SAVE_FAILED,
        /** Persistence outcome could not be established (or the sink threw). Recovery required. */
        UNCERTAIN,
        /** The owner selected different settings after the operation began; preserved, NOT activated. Recovery required. */
        CONFLICT
    }
    /** A relay-issued credential owned by the client until a sink reports SAVED; never printed. */
    public record Receipt(long actionId,LinkAction.Type type,URI endpoint,String token,String previousToken,
                          long settingsRevision,long connectionGeneration) {
        @Override public String toString() { return "LinkReceipt[#"+actionId+" "+type+", credential redacted]"; }
    }
    /**
     * Per-receipt delivery ownership. At most one attempt per receipt is outstanding: QUEUED (task created, sink not yet
     * entered) or EXECUTING (sink running). Only IDLE receipts may be retried or released.
     */
    public enum Attempt { IDLE, QUEUED, EXECUTING }
    public record Unresolved(Receipt receipt,Handoff state,Attempt attempt) {
        public Unresolved(Receipt receipt,Handoff state) { this(receipt,state,Attempt.IDLE); }
        /** True while a handoff is queued or executing; such a receipt can be neither retried nor discarded. */
        public boolean busy() { return attempt!=Attempt.IDLE; }
    }
    /** Mutable ledger entry; every field is guarded by the ledger lock. */
    private static final class Entry {
        final Receipt receipt; Handoff state=Handoff.PENDING; Attempt attempt=Attempt.QUEUED; long token;
        Entry(Receipt receipt,long token) { this.receipt=receipt; this.token=token; }
        Unresolved view() { return new Unresolved(receipt,state,attempt); }
    }
    /** Settings-side handoff of a received credential. Called only on the callback executor, never inline. */
    public interface CredentialSink { Handoff accept(Receipt receipt); }
    static final long QUEUE_TTL_NANOS=15_000_000_000L;
    /** Bound on unresolved receipts plus in-flight credential-bearing actions; admission is refused beyond it. */
    static final int MAX_RECEIPTS=4;
    private final ScheduledExecutorService worker=Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t=new Thread(r,"GUMIHO-Link"); t.setDaemon(true); return t;
    });
    private final ArrayBlockingQueue<LinkAction> commands=new ArrayBlockingQueue<>(8);
    private final ConcurrentLinkedDeque<Runnable> outbox=new ConcurrentLinkedDeque<>();
    private final Object ledgerLock=new Object();
    private final LinkedHashMap<Long,Entry> ledger=new LinkedHashMap<>();
    private long attemptSeq;
    private final Map<Long,LinkAction> receiptActions=new HashMap<>();
    private int reservations;
    private volatile java.util.function.LongSupplier settingsRevision=() -> 0L;
    private final java.util.concurrent.atomic.AtomicLong ids=new java.util.concurrent.atomic.AtomicLong();
    private volatile Executor callbackExecutor;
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
    /**
     * Callbacks (observers and the credential sink) run only here, never under a lifecycle lock and never inline. Until an
     * executor is set, or while it rejects work, notifications stay queued and are retried by {@link #deliverPending()}.
     */
    public void setCallbackExecutor(Executor executor) { callbackExecutor=executor; flush(); }
    public void setCredentialSink(CredentialSink next) { sink=next; flush(); }
    /** Revision of the owner-selected credential, stamped on each action at submission (see {@link Receipt}). */
    public void setSettingsRevisionSource(java.util.function.LongSupplier source) { settingsRevision=Objects.requireNonNull(source); }
    /** Retry queued notifications, e.g. after the executor rejected work. Safe to call from any thread holding no Link lock. */
    public void deliverPending() { flush(); }
    /** In-memory ledger of received credentials that are not (yet) confirmed saved. Not a persistence mechanism (RH-03). */
    public List<Unresolved> unresolvedReceipts() { synchronized(ledgerLock) { List<Unresolved> out=new ArrayList<>(); for(Entry e:ledger.values()) out.add(e.view()); return List.copyOf(out); } }
    /**
     * Owner decision: the receipt is no longer needed. Refused (false) while a handoff attempt is queued or executing,
     * because persistence may still complete; an executing filesystem operation is never cancelled. The only way to drop an
     * unsaved receipt.
     */
    public boolean release(long actionId) { return release(actionId,null); }
    /** As {@link #release(long)}, but only if the receipt is still in {@code expected} (null = any settled state). */
    public boolean release(long actionId,Handoff expected) {
        synchronized(ledgerLock) {
            Entry e=ledger.get(actionId);
            if(e==null || e.attempt!=Attempt.IDLE || (expected!=null && e.state!=expected)) return false;
            ledger.remove(actionId); receiptActions.remove(actionId); return true;
        }
    }
    /**
     * Owner recovery, local only: offer the SAME received credential to the sink again on the callback executor. Never
     * contacts the relay and never repeats the original rotation or provisioning request. The sink re-applies its revision
     * and ownership checks, so a newer owner selection still yields CONFLICT. Admitted only for a settled (IDLE) receipt, so a
     * second retry cannot rearm a queued or executing attempt.
     */
    public boolean retryHandoff(long actionId) {
        long token;
        synchronized(ledgerLock) {
            Entry e=ledger.get(actionId);
            if(e==null || e.attempt!=Attempt.IDLE) return false;
            e.state=Handoff.PENDING; e.attempt=Attempt.QUEUED; e.token=token=++attemptSeq;
        }
        enqueueAttempt(actionId,token); flush(); return true;
    }
    public void connect(String endpoint,String token,Sharing sharing) {
        synchronized(this) {
            desired=new Intent(LinkData.endpoint(endpoint),LinkData.token(token,"gl1_"),sharing,sample.context(),++revision);
            ++contextGeneration; clear("connection_changed"); status="Connecting | 연결 중"; start();
        }
        flush();
    }
    public void disconnect() { disconnect("disconnected"); }
    private void disconnect(String reason) {
        synchronized(this) { desired=null; ++revision; clear(reason); status="Disconnected | 연결 안 됨"; }
        flush();
    }
    public void sample(Sample next) {
        synchronized(this) {
            sample=next; sampledAt=System.nanoTime();
            Intent d=desired;
            if(d!=null && !Objects.equals(d.context,next.context())) {
                desired=new Intent(d.endpoint,d.token,d.sharing,next.context(),++revision); ++contextGeneration;
                clear("context_changed"); status="World changed; refreshing | 갱신 중";
            }
        }
        flush();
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
            terminateIfQueued(queued,result(queued,LinkAction.Outcome.CANCELLED,LinkError.Kind.LOCAL,0,reason,false,null));
        }
    }
    /** Cancel an action that has not been transmitted. Returns false if it already left the queue. */
    public boolean cancel(LinkAction action) {
        boolean done=commands.remove(action) | action.queued();
        boolean ended=done && terminateIfQueued(action,result(action,LinkAction.Outcome.CANCELLED,LinkError.Kind.LOCAL,0,"cancelled",false,null));
        flush(); return ended;
    }
    /** Terminal transition legal only before transmission; releases any receipt-capacity reservation. */
    private boolean terminateIfQueued(LinkAction a,LinkAction.Result r) {
        if(!a.finishIfQueued(r)) return false;
        releaseReservation(a); enqueueDelivery(a); return true;
    }
    private LinkAction.Result result(LinkAction a,LinkAction.Outcome outcome,LinkError.Kind kind,int status,String code,
                                     boolean transmitted,JsonObject answer) {
        return new LinkAction.Result(a.id,a.type,outcome,kind,status,code,transmitted,answer);
    }
    private void terminate(LinkAction a,LinkAction.Result r) {
        if(a.finish(r)) {
            if(r.outcome()!=LinkAction.Outcome.SUCCESS) releaseReservation(a);
            enqueueDelivery(a);
        }
    }
    private void releaseReservation(LinkAction a) {
        if(a.releaseReservation()) synchronized(ledgerLock) { --reservations; }
    }
    private void enqueueDelivery(LinkAction a) { outbox.add(a::notifyObserver); }
    private void enqueueAttempt(long actionId,long token) { outbox.add(() -> attempt(actionId,token)); }
    /**
     * Runs on the callback executor. Credential completion first (from the ledger, independent of any observer), then
     * the optional presentation observer. A sink failure or exception never loses the receipt.
     */
    /**
     * One handoff attempt, on the callback executor. Admission and completion are both checked against the attempt token
     * under the ledger lock, but the sink itself runs with no lock held. A stale or duplicate task (token no longer current,
     * or not QUEUED) does nothing.
     */
    private void attempt(long actionId,long token) {
        Receipt receipt=null; CredentialSink s; LinkAction owner=null, noSink=null;
        synchronized(ledgerLock) {
            Entry e=ledger.get(actionId);
            if(e==null || e.token!=token || e.attempt!=Attempt.QUEUED) return;
            s=sink;
            if(s==null) { e.attempt=Attempt.IDLE; noSink=receiptActions.get(actionId); }   // stays PENDING and owned; owner may retry
            else { e.attempt=Attempt.EXECUTING; receipt=e.receipt; owner=receiptActions.get(actionId); }
        }
        if(s==null) { if(noSink!=null) noSink.recordHandoff(Handoff.PENDING); return; }
        Handoff outcome=Handoff.UNCERTAIN;
        try { outcome=Objects.requireNonNullElse(s.accept(receipt),Handoff.UNCERTAIN); }
        catch(RuntimeException unknown) { outcome=Handoff.UNCERTAIN; }
        finally {
            synchronized(ledgerLock) {
                Entry e=ledger.get(actionId);
                if(e!=null && e.token==token && e.attempt==Attempt.EXECUTING) {
                    if(outcome==Handoff.SAVED) { ledger.remove(actionId); receiptActions.remove(actionId); }
                    else { e.state=outcome; e.attempt=Attempt.IDLE; }
                }
            }
        }
        if(owner!=null) owner.recordHandoff(outcome);
    }
    /**
     * Dispatch pending completions. Must only be called while holding no lifecycle lock. Never runs a task inline: when no
     * executor exists or it rejects, the task (and any credential receipt it carries) simply stays queued.
     */
    private void flush() {
        Executor executor=callbackExecutor;
        if(executor==null) return;
        Runnable task;
        while((task=outbox.poll())!=null) {
            try { executor.execute(task); }
            catch(RuntimeException rejected) { outbox.addFirst(task); return; }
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
        for(LinkAction a:commands) if(now-a.createdAt>QUEUE_TTL_NANOS && commands.remove(a))
            terminateIfQueued(a,result(a,LinkAction.Outcome.FAILED,LinkError.Kind.UNAVAILABLE,0,"queue_timeout",false,null));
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
                    terminateIfQueued(action,result(action,LinkAction.Outcome.CANCELLED,LinkError.Kind.LOCAL,0,"connection_changed",false,null));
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
                        if(failure.invalidatesView()) {
                            // Session stays valid; drop what we show and let the next cycle republish status before any snapshot.
                            synchronized(this) { if(desired==d) view=View.empty(); }
                            return;
                        }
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
                    // Ownership transfer: the reserved slot becomes a ledger entry; nothing is ever evicted to make room.
                    Receipt receipt=new Receipt(a.id,a.type,a.endpoint,value,a.previousToken,a.settingsRevision,a.connectionGeneration);
                    long token;
                    synchronized(ledgerLock) {
                        if(a.releaseReservation()) --reservations;
                        token=++attemptSeq; ledger.put(a.id,new Entry(receipt,token)); receiptActions.put(a.id,a);
                    }
                    enqueueAttempt(a.id,token);
                    if(a.type==LinkAction.Type.ROTATE_TOKEN) rebind(a.previousToken,value);
                }
            }
            LinkAction.Result r=result(a,LinkAction.Outcome.SUCCESS,null,200,"",true,a.type.credentialBearing ? null : answer);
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
        LinkAction a=new LinkAction(ids.incrementAndGet(),type,d==null?revision:d.revision,contextGeneration,settingsRevision.getAsLong(),binding,d,
                method,path,body,refresh,System.nanoTime(),d!=null?d.endpoint:endpoint,d!=null && type==LinkAction.Type.ROTATE_TOKEN?d.token:null);
        a.redeliverHook(() -> { enqueueDelivery(a); flush(); });
        return a;
    }
    /** Admission control: a credential-bearing action is only sent if its answer can be owned without evicting anything. */
    private boolean reserve(LinkAction a) {
        synchronized(ledgerLock) {
            if(ledger.size()+reservations>=MAX_RECEIPTS) return false;
            ++reservations; a.reserved(); return true;
        }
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
            else if(type.credentialBearing && !reserve(a)) rejectLocal(a,"receipt_capacity");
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
     * The received credential is owned by the client's receipt ledger and handed to the credential sink regardless of which
     * screen, connection revision or context exists when the response arrives. Observers never receive the secret.
     */
    public LinkAction provision(String endpoint,String credential,String displayName,String teamName,Consumer<LinkAction.Result> observer) {
        URI uri=LinkData.endpoint(endpoint);
        boolean create=credential.startsWith("glb_"); token(credential,create?"glb_":"gli_");
        disconnect();
        LinkAction a;
        synchronized(this) {
            a=newAction(LinkAction.Type.PROVISION,null,create?"glb_":"gli_",create?"POST":"POST",create?"/v1/teams":"/v1/join",null,false,uri);
            if(observer!=null) a.observe(observer);
            if(closed) rejectLocal(a,"closed");
            else if(!reserve(a)) rejectLocal(a,"receipt_capacity");
            else start();
        }
        if(a.admitted()) {
            try {
                worker.execute(() -> {
                    try {
                        if(closed) { terminateIfQueued(a,result(a,LinkAction.Outcome.CANCELLED,LinkError.Kind.LOCAL,0,"shutdown",false,null)); return; }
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
