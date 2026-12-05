package dev.gumiho.link;

import java.util.function.Consumer;

/**
 * Presentation-side ticket shared by the Link screens (client thread only). A screen watches at most one action at a time:
 * watching again, or {@link #revoke()} (screen closed, replaced, or covered by a confirmation dialog), makes every earlier
 * observer inert, so a late callback can never touch a replacement screen. The action keeps its result either way.
 */
final class LinkPresentation {
    private Object ticket;
    Consumer<LinkAction.Result> watch(Consumer<LinkAction.Result> body) {
        Object mine=new Object(); ticket=mine;
        return result -> { if(ticket!=mine) return; ticket=null; body.accept(result); };
    }
    void revoke() { ticket=null; }
    boolean watching() { return ticket!=null; }
}
