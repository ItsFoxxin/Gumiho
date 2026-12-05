package dev.gumiho.link;

import java.nio.file.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import static dev.gumiho.link.LinkAction.Outcome.*;
import static dev.gumiho.link.LinkData.*;
import static dev.gumiho.link.LinkLifecycleTest.*;

/**
 * F01/F02/F05: received-credential ownership, settings handoff, conflicts and capacity. Synthetic credentials and a temporary
 * settings directory only; the settings owner is a fake whose active object is never mutated in place.
 */
final class LinkCredentialTest {
    static final class FakeOwner implements LinkCredentialHandoff.Owner {
        volatile LinkSettings active; final AtomicLong revision=new AtomicLong(); final List<String> unresolved=Collections.synchronizedList(new ArrayList<>());
        FakeOwner(String endpoint) { active=new LinkSettings(); active.endpoint=endpoint; active.memberToken=MEMBER_KEY; active.sharing=new Sharing(List.of("MEMBER"),List.of()); }
        public LinkSettings active() { return active; }
        public void publish(LinkSettings saved) { active=saved; }
        public long credentialRevision() { return revision.get(); }
        public void advanceCredentialRevision() { revision.incrementAndGet(); }
        public void unresolved(LinkClient.Receipt r,LinkClient.Handoff o) { unresolved.add(o.name()); }
    }
    /** Relay + connected rig + owner + handoff sink with an injectable writer. */
    static final class Harness implements AutoCloseable {
        final Relay relay=new Relay(); final Rig rig=new Rig(); final FakeOwner owner; final AtomicInteger writes=new AtomicInteger();
        volatile LinkCredentialHandoff.Writer writer;
        Harness(boolean connect) throws Exception {
            owner=new FakeOwner(relay.url().toString());
            writer=p -> { writes.incrementAndGet(); return LinkCredentialHandoff.Save.SAVED; };
            rig.client.setSettingsRevisionSource(owner.revision::get);
            rig.client.setCredentialSink(new LinkCredentialHandoff(owner,p -> writer.write(p)));
            if(connect) { rig.connect(relay); rig.awaitConnected(); }
        }
        public void close() { rig.close(); relay.close(); }
    }
    static String key(char c) { return token("gl1_",c); }
    /** Relay answering credential routes with a different synthetic key each time. */
    static void rotating(Relay relay,String route,int[] n) {
        relay.routes.put(route,e -> Relay.send(e,200,"{\"token\":\""+key((char)('c'+n[0]++))+"\"}"));
    }

    static void run() throws Exception {
        savedPersists(); saveFailureIsNotHandoff(); uncertainSave(); newerOwnerRevision(); lateProvisioning(); multipleReceipts();
        failedSinkRecovers(); capacityPressure(); executorRejection(); screenGoneBeforeDelivery(); revisionAndContextChanges();
        disconnectDuringCompletion(); noImplicitConnectOrSharing(); contextChangeDuringDeferredDelivery();
    }

    // 1: successful save, real file, unrelated settings preserved
    private static void savedPersists() throws Exception {
        Path dir=Files.createTempDirectory("gumiho-link-handoff-");
        try(Harness h=new Harness(true)) {
            Path file=dir.resolve("private.json"); h.owner.active.save(file);
            LinkSettings before=h.owner.active;
            h.writer=LinkCredentialHandoff.fileWriter(file);
            Obs obs=new Obs(); LinkAction a=h.rig.client.rotateToken(obs); drain(a);
            check(obs.only().handoff()==LinkClient.Handoff.SAVED && obs.only().answer()==null,"rotation saved; observer never sees the key");
            check(h.owner.active!=before && h.owner.active.memberToken.equals(NEW_KEY),"saved settings published as a new object");
            check(before.memberToken.equals(MEMBER_KEY),"previous active object never mutated in place");
            check(h.owner.active.sharing.locationRoles().equals(List.of("MEMBER")) && h.owner.active.endpoint.equals(before.endpoint),"unrelated settings preserved");
            check(LinkSettings.load(file).memberToken.equals(NEW_KEY),"file holds the new key");
            check(h.rig.client.unresolvedReceipts().isEmpty() && h.owner.revision.get()==1,"ownership released only after SAVED");
        } finally { Files.deleteIfExists(dir.resolve("private.json")); Files.delete(dir); }
    }

    // 2: confirmed failure is not a successful handoff
    private static void saveFailureIsNotHandoff() throws Exception {
        try(Harness h=new Harness(true)) {
            h.writer=p -> { h.writes.incrementAndGet(); return LinkCredentialHandoff.Save.FAILED; };
            LinkSettings before=h.owner.active; Obs obs=new Obs();
            LinkAction a=h.rig.client.rotateToken(obs); drain(a);
            check(a.result().outcome()==SUCCESS && a.result().handoff()==LinkClient.Handoff.SAVE_FAILED,"local SUCCESS is distinct from persistence");
            check(h.owner.active==before && h.owner.revision.get()==0,"failed save never publishes proposed settings");
            var u=h.rig.client.unresolvedReceipts();
            check(u.size()==1 && u.get(0).state()==LinkClient.Handoff.SAVE_FAILED && u.get(0).receipt().token().equals(NEW_KEY),"failed receipt preserved");
            check(h.owner.unresolved.equals(List.of("SAVE_FAILED")),"owner told once");
            check(!u.get(0).receipt().toString().contains(NEW_KEY) && !a.result().toString().contains(NEW_KEY),"no plaintext in diagnostics");
        }
        // real file system failure: the parent of the settings file is a regular file
        Path dir=Files.createTempDirectory("gumiho-link-handoff-"); Path blocker=dir.resolve("blocker"); Files.writeString(blocker,"x");
        try {
            LinkSettings proposed=new LinkSettings(); proposed.memberToken=NEW_KEY;
            check(LinkCredentialHandoff.fileWriter(blocker.resolve("private.json")).write(proposed)==LinkCredentialHandoff.Save.FAILED,"unwritable location reports confirmed failure");
            Path file=dir.resolve("private.json"); proposed.save(file);
            check(LinkCredentialHandoff.fileWriter(file).write(proposed)==LinkCredentialHandoff.Save.SAVED,"read-back verified save");
        } finally { Files.deleteIfExists(blocker); Files.deleteIfExists(dir.resolve("private.json")); Files.delete(dir); }
    }

    // 3: uncertain outcomes keep the receipt and stay inactive
    private static void uncertainSave() throws Exception {
        for(boolean throwing:new boolean[]{false,true}) try(Harness h=new Harness(true)) {
            h.writer=p -> { if(throwing) throw new IllegalStateException("disk vanished"); return LinkCredentialHandoff.Save.UNCERTAIN; };
            LinkSettings before=h.owner.active;
            LinkAction a=h.rig.client.rotateToken(null); drain(a);
            check(a.result().handoff()==LinkClient.Handoff.UNCERTAIN && h.owner.active==before,"uncertain save is not a handoff and not active");
            check(h.rig.client.unresolvedReceipts().get(0).state()==LinkClient.Handoff.UNCERTAIN,"uncertain receipt retained");
        }
    }

    // 4: a newer owner credential selection is never overwritten
    private static void newerOwnerRevision() throws Exception {
        try(Harness h=new Harness(true)) {
            h.relay.routes.put("POST /v1/me/token",Relay.delay(400,"{\"token\":\""+NEW_KEY+"\"}"));
            Obs obs=new Obs(); LinkAction a=h.rig.client.rotateToken(obs);
            await(() -> h.relay.hits("POST /v1/me/token")>0,"rotation transmitted");
            LinkSettings newer=new LinkSettings(); newer.endpoint=h.owner.active.endpoint; newer.memberToken=key('z');
            h.owner.active=newer; h.owner.revision.incrementAndGet();            // owner selected another credential meanwhile
            drain(a);
            check(obs.only().handoff()==LinkClient.Handoff.CONFLICT,"conflict reported");
            check(h.owner.active==newer && h.owner.active.memberToken.equals(key('z')),"newer settings untouched");
            check(h.writes.get()==0,"conflicting receipt never written");
            check(h.rig.client.unresolvedReceipts().get(0).state()==LinkClient.Handoff.CONFLICT,"conflicting receipt preserved");
        }
    }

    // 5: late provisioning receipt after another credential was selected
    private static void lateProvisioning() throws Exception {
        try(Harness h=new Harness(false)) {
            h.relay.routes.put("POST /v1/join",Relay.delay(400,"{\"token\":\""+NEW_KEY+"\"}"));
            LinkAction a=h.rig.client.provision(h.relay.url().toString(),token("gli_",'q'),"Me","",null);
            await(() -> h.relay.hits("POST /v1/join")>0,"join transmitted");
            LinkSettings newer=h.owner.active.copy(); newer.memberToken=key('y'); h.owner.active=newer; h.owner.revision.incrementAndGet();
            drain(a);
            check(a.result().handoff()==LinkClient.Handoff.CONFLICT && h.owner.active==newer,"late provisioning key preserved, not activated");
            check(!h.rig.client.requested() && h.relay.hits("PUT /v1/me/status")==0,"late receipt neither connects nor shares");
        }
    }

    // 6: several credentials: each is owned separately
    private static void multipleReceipts() throws Exception {
        try(Harness h=new Harness(true)) {
            int[] n={0}; rotating(h.relay,"POST /v1/me/token",n);
            LinkAction first=h.rig.client.rotateToken(null); drain(first);
            check(first.result().handoff()==LinkClient.Handoff.SAVED && h.owner.active.memberToken.equals(key('c')),"first rotation saved");
            await(() -> h.rig.client.identity()!=null && h.rig.client.view().members().size()==2,"session resumed with the new key");
            LinkAction second=h.rig.client.rotateToken(null); drain(second);
            check(second.result().handoff()==LinkClient.Handoff.SAVED && h.owner.active.memberToken.equals(key('d')),"second rotation chained from the first");
        }
        try(Harness h=new Harness(false)) {
            h.writer=p -> LinkCredentialHandoff.Save.FAILED;
            int[] n={0}; rotating(h.relay,"POST /v1/join",n);
            LinkAction p1=h.rig.client.provision(h.relay.url().toString(),token("gli_",'1'),"A","",null);
            LinkAction p2=h.rig.client.provision(h.relay.url().toString(),token("gli_",'2'),"B","",null);
            drain(p1); drain(p2);
            Set<String> held=new HashSet<>(); for(var u:h.rig.client.unresolvedReceipts()) held.add(u.receipt().token());
            check(held.equals(Set.of(key('c'),key('d'))),"two unsaved credentials both preserved");
        }
    }

    // 7: a failing sink never loses the receipt; the owner can retry
    private static void failedSinkRecovers() throws Exception {
        try(Harness h=new Harness(true)) {
            AtomicBoolean broken=new AtomicBoolean(true);
            h.rig.client.setCredentialSink(r -> { if(broken.get()) throw new IllegalStateException("sink down"); return LinkClient.Handoff.SAVED; });
            Obs obs=new Obs(); LinkAction a=h.rig.client.rotateToken(obs); drain(a);
            check(obs.only().handoff()==LinkClient.Handoff.UNCERTAIN && h.rig.client.unresolvedReceipts().size()==1,"sink exception keeps the receipt UNCERTAIN");
            broken.set(false);
            check(h.rig.client.retryHandoff(a.id,a),"owner can retry");
            await(() -> h.rig.client.unresolvedReceipts().isEmpty(),"retry released ownership after SAVED");
            check(a.result().handoff()==LinkClient.Handoff.SAVED,"result reflects the final handoff");
            check(!h.rig.client.retryHandoff(a.id,a),"nothing left to retry");
        }
    }

    // 8: bounded admission; nothing already received is ever evicted
    private static void capacityPressure() throws Exception {
        try(Harness h=new Harness(false)) {
            h.writer=p -> LinkCredentialHandoff.Save.FAILED;
            int[] n={0}; rotating(h.relay,"POST /v1/join",n);
            List<LinkAction> first=new ArrayList<>();
            for(int i=0;i<LinkClient.MAX_RECEIPTS;i++) { LinkAction a=h.rig.client.provision(h.relay.url().toString(),token("gli_",(char)('1'+i)),"N"+i,"",null); drain(a); first.add(a); }
            check(h.rig.client.unresolvedReceipts().size()==LinkClient.MAX_RECEIPTS,"ledger filled");
            Set<String> before=new HashSet<>(); for(var u:h.rig.client.unresolvedReceipts()) before.add(u.receipt().token());
            Obs obs=new Obs(); LinkAction extra=h.rig.client.provision(h.relay.url().toString(),token("gli_",'9'),"X","",obs);
            check(!extra.admitted() && extra.result().code().equals("receipt_capacity") && obs.count()==1,"capacity exhaustion refuses admission locally");
            check(h.relay.hits("POST /v1/join")==LinkClient.MAX_RECEIPTS,"refused action never reached the relay");
            Set<String> after=new HashSet<>(); for(var u:h.rig.client.unresolvedReceipts()) after.add(u.receipt().token());
            check(before.equals(after),"no receipt evicted under pressure");
            check(h.rig.client.release(first.get(0).id) && !h.rig.client.release(first.get(0).id),"explicit owner release is the only way out");
            LinkAction again=h.rig.client.provision(h.relay.url().toString(),token("gli_",'8'),"Y","",null); drain(again);
            check(again.admitted() && again.result().outcome()==SUCCESS,"admission resumes after release");
        }
        // in-flight reservations count, and failed or cancelled actions give them back
        try(Harness h=new Harness(false)) {
            h.writer=p -> LinkCredentialHandoff.Save.FAILED;
            int[] n={0}; rotating(h.relay,"POST /v1/join",n);
            for(int i=0;i<LinkClient.MAX_RECEIPTS-1;i++) drain(h.rig.client.provision(h.relay.url().toString(),token("gli_",(char)('1'+i)),"N","",null));
            h.relay.routes.put("POST /v1/join",Relay.status(403,"forbidden"));
            LinkAction pending=h.rig.client.provision(h.relay.url().toString(),token("gli_",'7'),"P","",null);
            LinkAction refused=h.rig.client.provision(h.relay.url().toString(),token("gli_",'6'),"R","",null);
            check(pending.admitted(),"last slot reserved while in flight");
            drain(pending);
            check(!refused.admitted() && refused.result().code().equals("receipt_capacity"),"in-flight reservation counts against capacity");
            LinkAction retry=h.rig.client.provision(h.relay.url().toString(),token("gli_",'5'),"Q","",null); drain(retry);
            check(retry.admitted(),"a rejected provisioning gives its reservation back");
            check(h.rig.client.unresolvedReceipts().size()==LinkClient.MAX_RECEIPTS-1,"rejections create no receipts");
        }
    }

    // 9: executor rejection never persists inline
    private static void executorRejection() throws Exception {
        try(Harness h=new Harness(false)) {
            AtomicInteger sinkCalls=new AtomicInteger(); AtomicReference<String> sinkThread=new AtomicReference<>();
            h.rig.client.setCredentialSink(r -> { sinkCalls.incrementAndGet(); sinkThread.set(Thread.currentThread().getName()); return LinkClient.Handoff.SAVED; });
            h.rig.client.setCallbackExecutor(task -> { throw new RejectedExecutionException("client thread gone"); });
            Obs obs=new Obs(); LinkAction a=h.rig.client.provision(h.relay.url().toString(),token("gli_",'1'),"N","",obs);
            await(a::terminal,"relay answered");
            Thread.sleep(300);
            check(sinkCalls.get()==0 && obs.count()==0,"nothing ran inline while the executor rejected");
            check(a.result().outcome()==SUCCESS && h.rig.client.unresolvedReceipts().size()==1 && h.rig.client.unresolvedReceipts().get(0).state()==LinkClient.Handoff.PENDING,"result and receipt retained");
            ExecutorService ui=Executors.newSingleThreadExecutor(r -> { Thread t=new Thread(r,"fake-client-thread"); t.setDaemon(true); return t; });
            try {
                h.rig.client.setCallbackExecutor(ui);
                await(() -> sinkCalls.get()==1,"delivery resumed on the proper executor");
                check(sinkThread.get().equals("fake-client-thread"),"persistence only on the client thread");
                await(() -> obs.count()==1,"observer notified after the handoff");
                check(obs.only().handoff()==LinkClient.Handoff.SAVED && h.rig.client.unresolvedReceipts().isEmpty(),"handoff completed once");
            } finally { ui.shutdownNow(); }
        }
    }

    // 10: nobody is watching when the key arrives
    private static void screenGoneBeforeDelivery() throws Exception {
        try(Harness h=new Harness(true)) {
            h.relay.routes.put("POST /v1/me/token",Relay.delay(300,"{\"token\":\""+NEW_KEY+"\"}"));
            Obs screen=new Obs(); LinkAction a=h.rig.client.rotateToken(screen); a.observe(screen).detach();
            drain(a);
            check(screen.count()==0 && a.result().handoff()==LinkClient.Handoff.SAVED && h.owner.active.memberToken.equals(NEW_KEY),"key saved with no presentation attached");
            Obs late=new Obs(); a.observe(late); await(() -> late.count()==1,"stored result still retrievable");
            check(late.only().answer()==null,"late observer never receives the key");
        }
    }

    // 11: connection revision and world changes while the key is in flight
    private static void revisionAndContextChanges() throws Exception {
        try(Harness h=new Harness(true)) {
            h.relay.routes.put("POST /v1/me/token",Relay.delay(500,"{\"token\":\""+NEW_KEY+"\"}"));
            LinkAction a=h.rig.client.rotateToken(null);
            await(() -> h.relay.hits("POST /v1/me/token")>0,"transmitted");
            h.rig.client.connect(h.relay.url().toString(),MEMBER_KEY,Sharing.none());       // revision changes
            h.rig.sample.set(Rig.sample("minecraft:the_nether")); h.rig.client.sample(h.rig.sample.get());  // context changes
            drain(a);
            check(a.result().handoff()==LinkClient.Handoff.SAVED && h.owner.active.memberToken.equals(NEW_KEY),"key saved across revision and context changes");
            check(h.rig.client.requested() && h.rig.client.status()!=null,"requested connection continues with the new key");
        }
    }

    // 12: explicit disconnect stays authoritative
    private static void disconnectDuringCompletion() throws Exception {
        try(Harness h=new Harness(true)) {
            h.relay.routes.put("POST /v1/me/token",Relay.delay(500,"{\"token\":\""+NEW_KEY+"\"}"));
            LinkAction a=h.rig.client.rotateToken(null);
            await(() -> h.relay.hits("POST /v1/me/token")>0,"transmitted");
            h.rig.client.disconnect(); drain(a);
            Thread.sleep(1300);
            check(a.result().handoff()==LinkClient.Handoff.SAVED && h.owner.active.memberToken.equals(NEW_KEY),"key saved after explicit disconnect");
            check(!h.rig.client.requested() && h.rig.client.view().members().isEmpty() && h.rig.client.status().startsWith("Disconnected"),"no implicit reconnect");
        }
    }

    // 13: provisioning and receipts never connect or enable sharing
    private static void noImplicitConnectOrSharing() throws Exception {
        try(Harness h=new Harness(false)) {
            LinkAction a=h.rig.client.provision(h.relay.url().toString(),token("glb_",'o'),"Me","Team",null); drain(a);
            check(a.result().handoff()==LinkClient.Handoff.SAVED,"provisioned key saved");
            check(h.owner.active.sharing.equals(Sharing.none()),"activating a provisioned key resets sharing to OFF");
            Thread.sleep(1300);
            check(!h.rig.client.requested() && h.relay.hits("GET /v1/session")==0 && h.relay.hits("PUT /v1/me/status")==0,"no connection or upload");
        }
    }

    // plus: the world changes between the relay's answer and the client-thread handoff
    private static void contextChangeDuringDeferredDelivery() throws Exception {
        try(Harness h=new Harness(true)) {
            List<Runnable> deferred=Collections.synchronizedList(new ArrayList<>());
            h.rig.client.setCallbackExecutor(deferred::add);
            Obs obs=new Obs(); LinkAction a=h.rig.client.rotateToken(obs); await(a::terminal,"relay answered");
            h.rig.sample.set(Rig.sample("minecraft:the_end")); h.rig.client.sample(h.rig.sample.get());
            await(() -> !deferred.isEmpty(),"delivery queued");
            check(h.rig.client.unresolvedReceipts().get(0).state()==LinkClient.Handoff.PENDING,"owned while waiting for the client thread");
            for(Runnable r:new ArrayList<>(deferred)) r.run();
            check(obs.only().handoff()==LinkClient.Handoff.SAVED && h.owner.active.memberToken.equals(NEW_KEY),"context change did not affect credential delivery");
        }
    }
}
