package dev.gumiho.link;

import com.google.gson.JsonObject;
import java.net.URI;
import java.util.function.Consumer;

/**
 * One Link action (ARCH-06). The action, not the screen that requested it, owns the lifecycle: it ends in exactly one local
 * terminal {@link Result}. A local outcome never implies exactly-once remote mutation: {@link Outcome#UNKNOWN} means a
 * transmitted request could not be confirmed. A local SUCCESS of a credential-bearing action means the relay answered; it says
 * nothing about persistence, which is reported separately by {@link Result#handoff()}.
 *
 * <p><b>Observer contract</b> (a replaceable single presentation observer, not an event bus):
 * <ul>
 * <li>At most one observer is attached; {@link #observe} replaces any previous one, which will not be called afterwards.</li>
 * <li>The terminal result is stored on the action and is independent of any observer: {@link #result()} always returns it.</li>
 * <li>An observer is notified at most once per action. If the action ended while no observer was attached, the first observer
 *     attached afterwards receives the stored result once; after a notification further attachments are not notified.</li>
 * <li>{@link Subscription#detach()} before notification suppresses it (the result is kept); detaching a replaced observer is a no-op.</li>
 * <li>An observer that throws counts as notified; the exception is contained and never retried or propagated.</li>
 * <li>Notifications run on the client's callback executor outside lifecycle locks. Credential completion never depends on
 *     the observer: it runs first, from the client's receipt ledger.</li>
 * </ul>
 */
public final class LinkAction {
    public enum Type {
        PING(false),CLEAR_PINGS(false),INVITE(false),SET_ROLE(false),REMOVE_MEMBER(false),
        ROTATE_TOKEN(true),TRANSFER_FOUNDER(false),PROVISION(true);
        public final boolean credentialBearing;
        Type(boolean credentialBearing) { this.credentialBearing=credentialBearing; }
    }
    public enum State { QUEUED,TRANSMITTED,TERMINAL }
    public enum Outcome { REJECTED,CANCELLED,SUCCESS,FAILED,UNKNOWN }
    /**
     * @param answer relay answer on SUCCESS for non-credential actions (an invite secret); never set for credential-bearing
     *               actions, whose secret lives only in the client's receipt ledger. toString never prints it.
     * @param handoff for a successful credential-bearing action, what became of the received key (null otherwise)
     */
    public record Result(long actionId,Type type,Outcome outcome,LinkError.Kind error,int status,String code,
                         boolean transmitted,JsonObject answer,LinkClient.Handoff handoff) {
        public Result(long actionId,Type type,Outcome outcome,LinkError.Kind error,int status,String code,boolean transmitted,JsonObject answer) {
            this(actionId,type,outcome,error,status,code,transmitted,answer,null);
        }
        public String message() { return LinkError.describe(this); }
        public Result withHandoff(LinkClient.Handoff value) { return new Result(actionId,type,outcome,error,status,code,transmitted,answer,value); }
        @Override public String toString() { return "LinkResult["+type+" #"+actionId+" "+outcome+" "+error+" "+status+" "+handoff+"]"; }
    }
    public interface Subscription { void detach(); }

    public final long id;
    public final Type type;
    public final long connectionGeneration, contextGeneration;
    /** Revision of the owner-selected credential when the action was submitted; receipts carry it for conflict detection. */
    public final long settingsRevision;
    /** Credential the action is bound to by class only (never the secret): "gl1_" member, "glb_"/"gli_" provisioning. */
    public final String credentialBinding;
    final Object owner;
    final String method, path;
    final JsonObject body;
    final boolean refreshSession;
    final long createdAt;
    final URI endpoint;
    final String previousToken;
    volatile boolean admitted=true;
    private State state=State.QUEUED;
    private Result result;
    private boolean sinkClaimed, notified, reservation;
    private Consumer<Result> observer;
    private Runnable redeliver=() -> { };

    LinkAction(long id,Type type,long connectionGeneration,long contextGeneration,long settingsRevision,String credentialBinding,Object owner,
               String method,String path,JsonObject body,boolean refreshSession,long createdAt,URI endpoint,String previousToken) {
        this.id=id; this.type=type; this.connectionGeneration=connectionGeneration; this.contextGeneration=contextGeneration;
        this.settingsRevision=settingsRevision; this.credentialBinding=credentialBinding; this.owner=owner; this.method=method; this.path=path;
        this.body=body; this.refreshSession=refreshSession; this.createdAt=createdAt; this.endpoint=endpoint; this.previousToken=previousToken;
    }
    public synchronized State state() { return state; }
    public synchronized boolean terminal() { return state==State.TERMINAL; }
    /** The stored terminal result (null until terminal), independent of observer notification. */
    public synchronized Result result() { return result; }
    /** False when the action was refused locally at submission and was never queued. */
    public boolean admitted() { return admitted; }
    synchronized boolean markTransmitted() { if(state!=State.QUEUED) return false; state=State.TRANSMITTED; return true; }
    synchronized boolean queued() { return state==State.QUEUED; }
    synchronized boolean finish(Result next) {
        if(state==State.TERMINAL) return false;
        state=State.TERMINAL; result=next; return true;
    }
    /** Terminal transition that is only legal before transmission. */
    synchronized boolean finishIfQueued(Result next) { return state==State.QUEUED && finish(next); }
    synchronized void recordHandoff(LinkClient.Handoff value) { if(result!=null) result=result.withHandoff(value); }
    synchronized void reserved() { reservation=true; }
    /** True exactly once while a receipt-capacity reservation is held. */
    synchronized boolean releaseReservation() { boolean held=reservation; reservation=false; return held; }
    /** Claim the single handoff delivery for the next receipt hand-off attempt. */
    synchronized boolean claimDelivery() { if(sinkClaimed) return false; sinkClaimed=true; return true; }
    synchronized void rearmDelivery() { sinkClaimed=false; }
    void redeliverHook(Runnable hook) { synchronized(this) { redeliver=hook; } }
    /**
     * Attach the single presentation observer, replacing any previous one. If the action already ended and nobody was told
     * yet, the stored result is delivered (through the client's callback executor) to this observer.
     */
    public Subscription observe(Consumer<Result> next) {
        boolean late;
        Runnable hook;
        synchronized(this) { observer=next; late=state==State.TERMINAL && !notified; hook=redeliver; }
        if(late) hook.run();
        return () -> { synchronized(LinkAction.this) { if(observer==next) observer=null; } };
    }
    /** Runs on the callback executor, outside every lifecycle lock. Observer exceptions are contained. */
    void notifyObserver() {
        Consumer<Result> target; Result shown;
        synchronized(this) { if(notified || observer==null) return; notified=true; target=observer; shown=result; }
        try { target.accept(shown); } catch(RuntimeException ignored) { }
    }
    @Override public String toString() { return "LinkAction[#"+id+" "+type+" "+state()+"]"; }
}
