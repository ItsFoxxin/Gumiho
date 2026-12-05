package dev.gumiho.link;

import com.google.gson.JsonObject;
import java.net.URI;
import java.util.function.Consumer;

/**
 * One queued Link action (ARCH-06). The action, not the screen that requested it, owns the lifecycle:
 * it ends in exactly one local terminal {@link Result}. A local outcome never implies exactly-once
 * remote mutation: {@link Outcome#UNKNOWN} means a transmitted request could not be confirmed.
 * Presentation attaches and detaches an observer; detaching never discards the result.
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
    /** @param answer relay answer on SUCCESS; may hold a secret, so toString never prints it. */
    public record Result(long actionId,Type type,Outcome outcome,LinkError.Kind error,int status,String code,
                         boolean transmitted,JsonObject answer) {
        public String message() { return LinkError.describe(this); }
        public Result withoutAnswer() { return new Result(actionId,type,outcome,error,status,code,transmitted,null); }
        @Override public String toString() { return "LinkResult["+type+" #"+actionId+" "+outcome+" "+error+" "+status+"]"; }
    }
    public interface Subscription { void detach(); }

    public final long id;
    public final Type type;
    public final long connectionGeneration, contextGeneration;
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
    private LinkClient.Receipt receipt;
    private boolean sinkClaimed, sinkHandled, notified;
    private Consumer<Result> observer;
    private Runnable redeliver=() -> { };

    LinkAction(long id,Type type,long connectionGeneration,long contextGeneration,String credentialBinding,Object owner,
               String method,String path,JsonObject body,boolean refreshSession,long createdAt,URI endpoint,String previousToken) {
        this.id=id; this.type=type; this.connectionGeneration=connectionGeneration; this.contextGeneration=contextGeneration;
        this.credentialBinding=credentialBinding; this.owner=owner; this.method=method; this.path=path; this.body=body;
        this.refreshSession=refreshSession; this.createdAt=createdAt; this.endpoint=endpoint; this.previousToken=previousToken;
    }
    public synchronized State state() { return state; }
    public synchronized boolean terminal() { return state==State.TERMINAL; }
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
    synchronized void receipt(LinkClient.Receipt value) { receipt=value; }
    synchronized LinkClient.Receipt claimReceipt() {
        if(sinkClaimed) return null; sinkClaimed=true; return receipt;
    }
    /** Once a sink owns the credential, the action stops holding the secret. */
    synchronized void sinkHandled(boolean value) { sinkHandled=value; if(value && result!=null) result=result.withoutAnswer(); }
    synchronized boolean sinkHandled() { return sinkHandled; }
    void redeliverHook(Runnable hook) { synchronized(this) { redeliver=hook; } }
    /**
     * Attach the single presentation observer. If the action already ended and nobody was told yet,
     * the stored result is delivered (through the client's callback executor) to this observer.
     */
    public Subscription observe(Consumer<Result> next) {
        boolean late;
        Runnable hook;
        synchronized(this) { observer=next; late=state==State.TERMINAL && !notified; hook=redeliver; }
        if(late) hook.run();
        return () -> { synchronized(LinkAction.this) { if(observer==next) observer=null; } };
    }
    /** Runs on the callback executor, outside every lifecycle lock. Observer exceptions are contained. */
    void notifyObserver(Result shown) {
        Consumer<Result> target;
        synchronized(this) { if(notified || observer==null) return; notified=true; target=observer; }
        try { target.accept(shown); } catch(RuntimeException ignored) { }
    }
    @Override public String toString() { return "LinkAction[#"+id+" "+type+" "+state()+"]"; }
}
