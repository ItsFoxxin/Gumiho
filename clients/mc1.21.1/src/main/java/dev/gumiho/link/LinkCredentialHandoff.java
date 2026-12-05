package dev.gumiho.link;

import java.io.IOException;
import java.nio.file.Path;
import java.util.Objects;

/**
 * Settings-side half of credential completion (RH-01). It decides whether a relay-issued member key can be ACTIVATED,
 * and never publishes proposed settings as active until persistence is established by read-back. It is not a durable
 * pending-credential service (RH-03): the file remains the only persistent credential authority, and receipts that are not
 * saved stay in the client's in-memory ledger. Runs on the client thread (the client's callback executor).
 */
public final class LinkCredentialHandoff implements LinkClient.CredentialSink {
    public enum Save { SAVED, FAILED, UNCERTAIN }
    public interface Writer { Save write(LinkSettings proposed); }
    /** Owner-side view of the active settings. All calls happen on the client thread. */
    public interface Owner {
        LinkSettings active();
        void publish(LinkSettings saved);
        /** Revision of the owner-selected credential (endpoint + member key); advanced on every owner or handoff change. */
        long credentialRevision();
        void advanceCredentialRevision();
        /**
         * Called for every receipt that was preserved but not activated (failed, uncertain or conflicting). Deliberately carries
         * no credential: the key stays in the client's ledger and is never pushed to any external channel automatically.
         */
        void unresolved(long actionId,LinkAction.Type type,LinkClient.Handoff outcome);
    }
    private final Owner owner; private final Writer writer;
    public LinkCredentialHandoff(Owner owner,Writer writer) { this.owner=Objects.requireNonNull(owner); this.writer=Objects.requireNonNull(writer); }

    @Override public LinkClient.Handoff accept(LinkClient.Receipt receipt) {
        LinkSettings active=owner.active();
        // Preserve, never silently replace, what the owner selected after this operation was submitted.
        if(receipt.settingsRevision()!=owner.credentialRevision()) return conflict(receipt);
        if(receipt.type()==LinkAction.Type.ROTATE_TOKEN && !Objects.equals(receipt.previousToken(),active.memberToken)) return conflict(receipt);
        LinkSettings proposed=active.copy();
        proposed.memberToken=receipt.token();
        if(receipt.type()==LinkAction.Type.PROVISION) { proposed.endpoint=receipt.endpoint().toString(); proposed.sharing=LinkData.Sharing.none(); }
        try { proposed.validate(); }
        catch(RuntimeException invalid) { return failed(receipt,LinkClient.Handoff.SAVE_FAILED); }
        Save saved;
        try { saved=writer.write(proposed); } catch(RuntimeException unknown) { saved=Save.UNCERTAIN; }
        if(saved==Save.SAVED) { owner.publish(proposed); owner.advanceCredentialRevision(); return LinkClient.Handoff.SAVED; }
        return failed(receipt,saved==Save.FAILED ? LinkClient.Handoff.SAVE_FAILED : LinkClient.Handoff.UNCERTAIN);
    }
    private LinkClient.Handoff conflict(LinkClient.Receipt receipt) { return failed(receipt,LinkClient.Handoff.CONFLICT); }
    private LinkClient.Handoff failed(LinkClient.Receipt receipt,LinkClient.Handoff outcome) {
        try { owner.unresolved(receipt.actionId(),receipt.type(),outcome); } catch(RuntimeException ignored) { }
        return outcome;
    }

    /** Persistence by atomic replace, then read-back: SAVED only when the file demonstrably holds the proposal. */
    public static Writer fileWriter(Path path) {
        return proposed -> {
            boolean threw=false;
            try { proposed.save(path); } catch(IOException | RuntimeException e) { threw=true; }
            try {
                LinkSettings back=LinkSettings.load(path);
                boolean same=back.memberToken.equals(proposed.memberToken) && back.endpoint.equals(proposed.endpoint)
                        && back.sharing.equals(proposed.sharing);
                if(same) return Save.SAVED;           // persisted, even if cleanup afterwards threw
                return threw ? Save.FAILED : Save.UNCERTAIN;
            } catch(IOException | RuntimeException unreadable) { return Save.UNCERTAIN; }
        };
    }
}
