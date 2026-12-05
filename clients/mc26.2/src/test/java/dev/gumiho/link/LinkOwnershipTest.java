package dev.gumiho.link;

import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import java.util.function.Function;
import static dev.gumiho.link.LinkCredentialTest.*;
import static dev.gumiho.link.LinkData.*;
import static dev.gumiho.link.LinkLifecycleTest.*;

/**
 * RH01-R01: exclusive per-receipt handoff ownership. Every interleaving is forced with a controlled executor, latches and
 * barriers (no timing loops decide the outcome): the "client thread" is a hand-driven queue, the sink blocks on a latch, and
 * stale tasks are re-run on purpose. Synthetic credentials only.
 */
final class LinkOwnershipTest {
    /** Hand-driven stand-in for the Minecraft client thread. Keeps every task it was ever given so stale ones can be replayed. */
    static final class Ex implements Executor {
        final List<Runnable> all=Collections.synchronizedList(new ArrayList<>());
        final ConcurrentLinkedQueue<Runnable> pending=new ConcurrentLinkedQueue<>();
        volatile boolean reject;
        public void execute(Runnable r) { if(reject) throw new RejectedExecutionException("client thread unavailable"); all.add(r); pending.add(r); }
        int queued() { return pending.size(); }
        void runAll() { Runnable r; while((r=pending.poll())!=null) r.run(); }
        /** Run on a separate thread so the caller can observe the executing state; join() ends it. */
        Thread async(Runnable r) { Thread t=new Thread(r,"fake-client-thread"); t.setDaemon(true); t.start(); return t; }
    }
    /** Sink whose behavior and blocking are controlled per call. */
    static final class Sink implements LinkClient.CredentialSink {
        final AtomicInteger calls=new AtomicInteger(); final List<String> seen=Collections.synchronizedList(new ArrayList<>());
        volatile Function<LinkClient.Receipt,LinkClient.Handoff> next=r -> LinkClient.Handoff.UNCERTAIN;
        volatile CountDownLatch entered=new CountDownLatch(1), proceed=new CountDownLatch(0);
        volatile Runnable inside=() -> { };
        public LinkClient.Handoff accept(LinkClient.Receipt r) {
            calls.incrementAndGet(); seen.add(Thread.currentThread().getName()); inside.run();
            entered.countDown();
            try { if(!proceed.await(15,TimeUnit.SECONDS)) throw new IllegalStateException("test sink never released"); }
            catch(InterruptedException e) { throw new IllegalStateException(e); }
            return next.apply(r);
        }
        /** Next call blocks inside the sink until {@link #open()}. */
        void block() { entered=new CountDownLatch(1); proceed=new CountDownLatch(1); }
        void open() { proceed.countDown(); }
    }
    static final class Fx implements AutoCloseable {
        final Harness h; final Ex ex=new Ex(); final Sink sink=new Sink(); final int[] n={0};
        Fx() throws Exception {
            h=new Harness(false); rotating(h.relay,"POST /v1/join",n);
            h.rig.client.setCredentialSink(sink); h.rig.client.setCallbackExecutor(ex);
        }
        LinkClient client() { return h.rig.client; }
        /** A received, not yet delivered receipt: the relay answered and the client owns the key. */
        LinkAction receive() throws Exception {
            LinkAction a=client().provision(h.relay.url().toString(),token("gli_",(char)('1'+n[0])),"N","",null);
            await(a::terminal,"relay answered"); await(() -> unresolved(a.id)!=null,"receipt owned"); return a;
        }
        LinkClient.Unresolved unresolved(long id) {
            for(var u:client().unresolvedReceipts()) if(u.receipt().actionId()==id) return u; return null;
        }
        /** Tasks created by the client for one receipt's initial delivery are the first of {@link Ex#all}. */
        public void close() { sink.open(); h.close(); }
    }
    static void awaitState(Fx f,long id,LinkClient.Attempt attempt,LinkClient.Handoff state,String why) throws Exception {
        await(() -> { var u=f.unresolved(id); return u!=null && u.attempt()==attempt && u.state()==state; },why);
    }

    static void run() throws Exception {
        repeatedRetryBeforeDelivery(); concurrentRetries(); retryAndReleaseWhileExecuting(); discardWhileQueued();
        staleQueuedTask(); staleCompletion(); executorRejectionThenDelivery(); failedAndUncertainRetain(); savedReleasesOnce();
        independentReceipts(); capacityAccounting(); recoveryIsLocalOnly(); callbacksOutsideMonitors();
    }

    // 1: a receipt that is queued already owns its attempt; retry cannot add another or rearm it
    private static void repeatedRetryBeforeDelivery() throws Exception {
        try(Fx f=new Fx()) {
            f.ex.reject=true;                                  // initial delivery stays queued in the client's outbox
            LinkAction a=f.receive();
            check(f.unresolved(a.id).attempt()==LinkClient.Attempt.QUEUED && f.unresolved(a.id).busy(),"initial delivery is the receipt's queued attempt");
            for(int i=0;i<5;i++) check(!f.client().retryHandoff(a.id),"retry refused while the attempt is queued");
            f.ex.reject=false; f.client().deliverPending();
            long attempts=f.ex.all.size();
            check(attempts==2,"exactly one attempt task plus one observer task, not "+attempts);   // attempt + observer
            f.ex.runAll();
            check(f.sink.calls.get()==1,"one sink call for one attempt");
            awaitState(f,a.id,LinkClient.Attempt.IDLE,LinkClient.Handoff.UNCERTAIN,"attempt settled");
        }
    }

    // 2: simultaneous retries of the same settled receipt admit exactly one
    private static void concurrentRetries() throws Exception {
        try(Fx f=new Fx()) {
            LinkAction a=f.receive(); f.ex.runAll(); check(f.sink.calls.get()==1,"initial attempt ran");
            int threads=8; CyclicBarrier go=new CyclicBarrier(threads); AtomicInteger admitted=new AtomicInteger();
            List<Thread> ts=new ArrayList<>();
            for(int i=0;i<threads;i++) { Thread t=new Thread(() -> {
                try { go.await(); if(f.client().retryHandoff(a.id)) admitted.incrementAndGet(); } catch(Exception e) { throw new IllegalStateException(e); }
            }); t.setDaemon(true); t.start(); ts.add(t); }
            for(Thread t:ts) t.join();
            check(admitted.get()==1,"exactly one concurrent retry admitted, not "+admitted.get());
            check(f.ex.queued()==1,"exactly one queued attempt task");
            f.ex.runAll(); check(f.sink.calls.get()==2,"one extra sink call, not one per retry");
        }
    }

    // 3 + 5: while the sink executes, retry cannot rearm and discard cannot release; the sink never sees a second call
    private static void retryAndReleaseWhileExecuting() throws Exception {
        try(Fx f=new Fx()) {
            LinkAction a=f.receive(); f.sink.block();
            Thread run=f.ex.async(f.ex::runAll);
            check(f.sink.entered.await(15,TimeUnit.SECONDS),"sink entered");
            check(f.unresolved(a.id).attempt()==LinkClient.Attempt.EXECUTING,"attempt is executing");
            // these calls come from other threads while the sink is blocked: they also prove no lifecycle monitor is held
            check(!f.client().retryHandoff(a.id) && !f.client().retryHandoff(a.id),"repeated retry cannot rearm an executing attempt");
            check(!f.client().release(a.id) && !f.client().release(a.id,LinkClient.Handoff.PENDING),"discard refused while executing");
            check(f.ex.all.size()==2 && f.sink.calls.get()==1,"no second attempt task or sink call created");
            check(f.client().unresolvedReceipts().size()==1,"receipt still owned");
            f.sink.next=r -> LinkClient.Handoff.SAVE_FAILED; f.sink.open(); run.join();
            awaitState(f,a.id,LinkClient.Attempt.IDLE,LinkClient.Handoff.SAVE_FAILED,"outcome recorded once the sink returned");
            check(!f.client().release(a.id,LinkClient.Handoff.UNCERTAIN),"stale confirmation naming another state cannot release");
            check(f.client().release(a.id,LinkClient.Handoff.SAVE_FAILED),"matching settled confirmation releases");
        }
    }

    // 4: discard while delivery is queued is refused, the queued delivery still happens
    private static void discardWhileQueued() throws Exception {
        try(Fx f=new Fx()) {
            LinkAction a=f.receive();
            check(f.unresolved(a.id).attempt()==LinkClient.Attempt.QUEUED,"queued");
            check(!f.client().release(a.id) && f.client().unresolvedReceipts().size()==1,"discard refused while queued");
            f.sink.next=r -> LinkClient.Handoff.SAVED; f.ex.runAll();
            check(f.sink.calls.get()==1 && f.client().unresolvedReceipts().isEmpty(),"queued delivery still completed and saved");
        }
    }

    // 6: a stale queued task cannot claim a newer attempt
    private static void staleQueuedTask() throws Exception {
        try(Fx f=new Fx()) {
            LinkAction a=f.receive(); f.ex.runAll();                        // attempt 1 -> UNCERTAIN
            Runnable stale=f.ex.all.get(0);                                 // the first task is attempt 1's
            check(f.client().retryHandoff(a.id),"eligible retry admitted");
            check(f.unresolved(a.id).attempt()==LinkClient.Attempt.QUEUED,"attempt 2 queued");
            stale.run();                                                    // replay attempt 1's task before attempt 2 runs
            check(f.sink.calls.get()==1,"stale task did not call the sink");
            check(f.unresolved(a.id).attempt()==LinkClient.Attempt.QUEUED,"stale task did not consume the newer attempt");
            f.ex.runAll(); check(f.sink.calls.get()==2,"the newer attempt ran exactly once");
        }
    }

    // 7: a stale completion cannot replace a newer outcome
    private static void staleCompletion() throws Exception {
        try(Fx f=new Fx()) {
            LinkAction a=f.receive(); f.ex.runAll();                        // attempt 1 -> UNCERTAIN
            List<Runnable> old=new ArrayList<>(f.ex.all);
            check(f.client().retryHandoff(a.id),"retry");
            f.sink.block(); Thread run=f.ex.async(f.ex::runAll);            // attempt 2 executing
            check(f.sink.entered.await(15,TimeUnit.SECONDS),"attempt 2 executing");
            for(Runnable r:old) f.ex.async(r).join();                       // stale attempt-1 tasks replayed mid-flight
            check(f.sink.calls.get()==2 && f.unresolved(a.id).attempt()==LinkClient.Attempt.EXECUTING,"stale tasks touched nothing");
            f.sink.next=r -> LinkClient.Handoff.SAVED; f.sink.open(); run.join();
            check(f.client().unresolvedReceipts().isEmpty(),"attempt 2 outcome applied");
            for(Runnable r:old) r.run();
            for(Runnable r:new ArrayList<>(f.ex.all)) r.run();              // replay everything after the receipt is gone
            check(f.sink.calls.get()==2 && f.client().unresolvedReceipts().isEmpty(),"late replays cannot resurrect or re-deliver");
        }
    }

    // 8: executor rejection keeps ownership and one attempt; delivery later happens once
    private static void executorRejectionThenDelivery() throws Exception {
        try(Fx f=new Fx()) {
            f.ex.reject=true; LinkAction a=f.receive();
            f.client().deliverPending(); f.client().deliverPending();
            check(f.sink.calls.get()==0 && f.unresolved(a.id).attempt()==LinkClient.Attempt.QUEUED,"rejection leaves the one attempt queued, receipt owned");
            check(!f.client().retryHandoff(a.id),"retry while rejected cannot create a duplicate");
            check(!f.client().release(a.id),"ownership not lost while rejected");
            f.ex.reject=false; f.sink.next=r -> LinkClient.Handoff.SAVED; f.client().deliverPending(); f.ex.runAll();
            check(f.sink.calls.get()==1 && f.client().unresolvedReceipts().isEmpty(),"delivered exactly once, then released");
        }
    }

    // 9: FAILED and UNCERTAIN (including a throwing sink and an Error) retain ownership and allow retry
    private static void failedAndUncertainRetain() throws Exception {
        try(Fx f=new Fx()) {
            LinkAction a=f.receive();
            List<Function<LinkClient.Receipt,LinkClient.Handoff>> modes=List.of(
                    r -> LinkClient.Handoff.SAVE_FAILED, r -> LinkClient.Handoff.UNCERTAIN, r -> { throw new IllegalStateException("disk vanished"); },
                    r -> null, r -> LinkClient.Handoff.CONFLICT);
            LinkClient.Handoff[] expect={LinkClient.Handoff.SAVE_FAILED,LinkClient.Handoff.UNCERTAIN,LinkClient.Handoff.UNCERTAIN,LinkClient.Handoff.UNCERTAIN,LinkClient.Handoff.CONFLICT};
            for(int i=0;i<modes.size();i++) {
                f.sink.next=modes.get(i);
                if(i>0) check(f.client().retryHandoff(a.id),"retry admitted from "+f.unresolved(a.id).state());
                f.ex.runAll();
                var u=f.unresolved(a.id);
                check(u!=null && u.state()==expect[i] && u.attempt()==LinkClient.Attempt.IDLE,"mode "+i+" retains the receipt as "+expect[i]);
            }
            // an Error from the sink must not leave the receipt stuck EXECUTING
            f.sink.next=r -> { throw new AssertionError("synthetic"); };
            check(f.client().retryHandoff(a.id),"retry before error");
            Thread t=f.ex.async(() -> { try { f.ex.runAll(); } catch(AssertionError expected) { } }); t.join();
            var u=f.unresolved(a.id);
            check(u!=null && u.attempt()==LinkClient.Attempt.IDLE && u.state()==LinkClient.Handoff.UNCERTAIN,"an Error leaves the receipt owned and settled");
            check(f.client().retryHandoff(a.id),"still recoverable");
        }
    }

    // 10: SAVED releases ownership exactly once
    private static void savedReleasesOnce() throws Exception {
        try(Fx f=new Fx()) {
            Obs obs=new Obs(); LinkAction a=f.client().provision(f.h.relay.url().toString(),token("gli_",'1'),"N","",obs);
            await(a::terminal,"answered"); await(() -> f.unresolved(a.id)!=null,"owned");
            f.sink.next=r -> LinkClient.Handoff.SAVED; f.ex.runAll();
            check(f.client().unresolvedReceipts().isEmpty() && f.sink.calls.get()==1,"released after one SAVED");
            check(!f.client().release(a.id) && !f.client().retryHandoff(a.id),"nothing left to release or retry");
            for(Runnable r:new ArrayList<>(f.ex.all)) r.run();
            check(f.sink.calls.get()==1 && obs.count()==1 && obs.only().handoff()==LinkClient.Handoff.SAVED,"never delivered or announced twice");
        }
    }

    // 11: one receipt's attempt never constrains another
    private static void independentReceipts() throws Exception {
        try(Fx f=new Fx()) {
            LinkAction first=f.receive(); f.ex.runAll();                   // first -> UNCERTAIN
            LinkAction second=f.receive(); f.ex.runAll();                  // second -> UNCERTAIN
            check(f.sink.calls.get()==2,"both attempted");
            f.sink.block(); check(f.client().retryHandoff(first.id),"retry first");
            Thread run=f.ex.async(f.ex::runAll); check(f.sink.entered.await(15,TimeUnit.SECONDS),"first executing");
            check(f.unresolved(second.id).attempt()==LinkClient.Attempt.IDLE,"second unaffected");
            check(f.client().retryHandoff(second.id),"second retried while first executes");
            check(!f.client().release(second.id) && f.unresolved(second.id)!=null,"second not discardable while its own attempt is queued");
            f.sink.next=r -> LinkClient.Handoff.SAVED;
            f.sink.open(); run.join();
            f.ex.runAll();
            check(f.unresolved(first.id)==null && f.unresolved(second.id)==null,"both saved independently");
        }
    }

    // 12: reservations, ledger entries and attempts never miscount capacity
    private static void capacityAccounting() throws Exception {
        try(Fx f=new Fx()) {
            List<LinkAction> held=new ArrayList<>();
            for(int i=0;i<LinkClient.MAX_RECEIPTS;i++) held.add(f.receive());             // all four queued, nothing delivered
            LinkAction extra=f.client().provision(f.h.relay.url().toString(),token("gli_",'9'),"X","",null);
            check(!extra.admitted() && extra.result().code().equals("receipt_capacity"),"queued receipts still occupy capacity");
            for(LinkAction a:held) check(!f.client().release(a.id),"a queued receipt cannot be dropped to make room");
            f.ex.runAll();                                                                  // all UNCERTAIN
            for(LinkAction a:held) { check(f.client().retryHandoff(a.id),"retry"); check(!f.client().retryHandoff(a.id),"no double admit"); }
            check(f.client().unresolvedReceipts().size()==LinkClient.MAX_RECEIPTS,"retries neither add nor remove ledger entries");
            f.sink.next=r -> LinkClient.Handoff.SAVED; f.ex.runAll();
            check(f.client().unresolvedReceipts().isEmpty(),"all four saved");
            for(int i=0;i<LinkClient.MAX_RECEIPTS;i++) { LinkAction a=f.client().provision(f.h.relay.url().toString(),token("gli_",(char)('a'+i)),"R"+i,"",null); check(a.admitted(),"capacity fully restored, slot "+i); }
            LinkAction over=f.client().provision(f.h.relay.url().toString(),token("gli_",'z'),"Z","",null);
            check(!over.admitted(),"and exactly MAX again");
        }
    }

    // 13 + 14: recovery is local: no relay request, no connection, no sharing
    private static void recoveryIsLocalOnly() throws Exception {
        try(Fx f=new Fx()) {
            LinkAction a=f.receive(); f.ex.runAll();
            int joins=f.h.relay.hits("POST /v1/join"), sessions=f.h.relay.hits("GET /v1/session"), statuses=f.h.relay.hits("PUT /v1/me/status");
            for(int i=0;i<3;i++) { check(f.client().retryHandoff(a.id),"retry"); f.ex.runAll(); }
            Thread.sleep(1300);
            check(f.h.relay.hits("POST /v1/join")==joins,"recovery never retransmits the remote mutation");
            check(!f.client().requested() && f.h.relay.hits("GET /v1/session")==sessions && f.h.relay.hits("PUT /v1/me/status")==statuses,"recovery never connects or shares");
        }
    }

    // 15: the sink runs on the callback executor with no lifecycle monitor held, and may re-enter the client without deadlock
    private static void callbacksOutsideMonitors() throws Exception {
        try(Fx f=new Fx()) {
            LinkAction a=f.receive();
            java.lang.reflect.Field lock=LinkClient.class.getDeclaredField("ledgerLock"); lock.setAccessible(true);
            Object ledgerLock=lock.get(f.client());
            AtomicBoolean heldAny=new AtomicBoolean(); AtomicBoolean reentrantAdmitted=new AtomicBoolean(true); AtomicBoolean listed=new AtomicBoolean();
            f.sink.inside=() -> {
                if(Thread.holdsLock(f.client()) || Thread.holdsLock(ledgerLock) || Thread.holdsLock(a)) heldAny.set(true);
                reentrantAdmitted.set(f.client().retryHandoff(a.id) || f.client().release(a.id));  // must be refused: this attempt is executing
                listed.set(f.client().unresolvedReceipts().size()==1);
            };
            f.ex.runAll();
            check(!heldAny.get(),"sink ran holding no client, ledger or action monitor");
            check(!reentrantAdmitted.get() && listed.get(),"re-entrant retry/discard from inside the sink is refused without deadlock");
            check(f.unresolved(a.id)!=null && f.unresolved(a.id).attempt()==LinkClient.Attempt.IDLE,"attempt settled afterwards");
        }
    }
}
