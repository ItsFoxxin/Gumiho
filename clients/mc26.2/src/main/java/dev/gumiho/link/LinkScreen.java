package dev.gumiho.link;

import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.components.*;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.ConfirmScreen;
import net.minecraft.network.chat.*;
import net.minecraft.util.FormattedCharSequence;
import java.util.*;
import java.util.function.Consumer;
import static dev.gumiho.link.LinkData.*;

/** Paginated small-screen controls, deliberately separate from exported GUMIHO setups. */
public final class LinkScreen extends Screen {
    private final Screen parent;
    private int page,memberIndex,kind;
    private final Position point;
    private final Context pingContext;
    private String endpoint=LinkMod.settings.endpoint, credential=LinkMod.settings.memberToken, name="", team="";
    private String note=LinkMod.fileStatus;
    private boolean busy, browsePings;
    private final List<String> audience=new ArrayList<>();
        public LinkScreen(Screen parent) { this(parent,0,null); }
    public LinkScreen(Screen parent,int page,Position point) {
        super(Component.literal("GUMIHO Link | 구미호")); this.parent=parent; this.page=page; this.point=point;
        var c=net.minecraft.client.Minecraft.getInstance();
        pingContext=c==null?null:LinkMod.capture(c).context();
    }
    @Override protected void init() {
        int x=left()+10,w=panelWidth()-20,y=top()+48,half=(w-4)/2;
        if(width<320 || height<240) {
            button(width/2-50,height-28,100,"Done | 완료","",this::onClose); return;
        }
        int held=LinkMod.CLIENT.unresolvedReceipts().size();
        String[] tabs={"Connect 연결","Share 공유","Ping 핑","Team 팀",held==0?"Keys 키":"Keys! "+held};
        for(int i=0;i<5;i++) { int tab=i; button(x+i*(w/5),top()+26,w/5-3,tabs[i],i==4?"Received member keys that are not saved as your active key.":"",() -> { page=tab; rebuildWidgets(); }); }
        if(page==0) {
            field(x,y,w,"Relay URL | 릴레이 주소",endpoint,v -> endpoint=v,false);
            field(x,y+24,w,"Member / invite / owner token | 인증 키",credential,v -> credential=v,true);
            field(x,y+48,half,"Display name | 표시 이름",name,v -> name=v,false);
            field(x+half+4,y+48,half,"New team name | 새 팀 이름",team,v -> team=v,false);
            button(x,y+70,half,"Save + Connect | 연결","Saves a private plaintext member key on this computer. Never share this file or put it in a modpack.",this::connect);
            button(x+half+4,y+70,half,"Disconnect | 연결 끊기","Clear local data now; relay data expires within five seconds if unreachable.",() -> { LinkMod.CLIENT.disconnect(); note="Disconnected; local data cleared"; });
            button(x,y+94,w,"Join / Create | 가입 / 생성","Paste gli_ invite to join; glb_ owner key to create. Does not auto-connect or upload.",this::provision);
            button(x,y+116,w,"Forget member key | 키 삭제","Disconnect and remove saved member credential. Does not leave or delete your relay team.",() -> {
                LinkMod.CLIENT.disconnect(); LinkSettings proposed=LinkMod.settings.copy(); proposed.memberToken="";
                if(commit(proposed)) credential="";
            });
        } else if(page==1) {
            for(int i=0;i<ROLES.size();i++) {
                String role=ROLES.get(i); var sharing=LinkMod.settings.sharing;
                button(x,y+i*24,half,on(sharing.locationRoles().contains(role))+" XYZ "+role,"Exact role only. Founder has no visibility bypass. Changing disconnects; reconnect to apply.",() -> toggle(role,true));
                button(x+half+4,y+i*24,half,on(sharing.statsRoles().contains(role))+" Stats "+role,"Own health, hunger, armor percent, held item IDs only; never inventory contents.",() -> toggle(role,false));
            }
            button(x,y+116,w,"All sharing OFF | 공유 모두 끄기","Immediately disconnect, then clear both audiences.",() -> {
                LinkMod.CLIENT.disconnect(); LinkSettings proposed=LinkMod.settings.copy(); proposed.sharing=Sharing.none();
                commit(proposed); rebuildWidgets();
            });
        } else if(page==2) {
            button(x,y,w,KINDS.get(kind)+" · "+(point==null?"Use Ping key | 핑 키":LinkMod.point(point)),"The Ping key captures the looked-at hit point, or your position if aiming at empty air.",() -> { kind=(kind+1)%KINDS.size(); rebuildWidgets(); });
            for(int i=0;i<ROLES.size();i++) {
                String role=ROLES.get(i);
                button(x+(i%2)*(half+4),y+22+(i/2)*24,half,on(audience.contains(role))+" "+role,"This ping only: choose exact recipient roles.",() -> { if(!audience.remove(role)) audience.add(role); rebuildWidgets(); });
            }
            button(x,y+92,w,"Send this point | 이 위치 보내기","WARNING: sends this exact point even when continuous location sharing is OFF. Expires after 30 seconds.",() -> {
                var current=LinkMod.capture(minecraft).context();
                if(point==null || pingContext==null || !Objects.equals(pingContext,current)) note="Use the Ping key in the current multiplayer world first";
                else {
                    LinkAction action=LinkMod.CLIENT.ping(point,KINDS.get(kind),audience,watch(null));
                    note=action.admitted()?"Ping queued; shares point even with XYZ OFF":"Connect and choose an audience first";
                }
            });
            button(x,y+116,w,"Clear my pings | 내 핑 삭제","Removes your active pings after the next successful request.",() -> note=LinkMod.CLIENT.clearPings(watch(null)).admitted()?"Clear queued":"Not connected");
        } else if(page==4) {
            var rows=LinkMod.CLIENT.unresolvedReceipts();
            button(x,y,half,"< Previous | 이전","Select a received key.",() -> { receiptIndex=Math.max(0,receiptIndex-1); selectedReceipt=-1; rebuildWidgets(); });
            button(x+half+4,y,half,"Next | 다음 >","Select a received key.",() -> { receiptIndex++; selectedReceipt=-1; rebuildWidgets(); });
            LinkClient.Unresolved u=selectedUnresolved(rows);
            if(u!=null) {
                long id=u.receipt().actionId();
                button(x,y+70,half,"Retry local save | 다시 저장","Saves this same key again. Does not contact the relay and never repeats the rotation or join. Newer credential choices still win.",
                        () -> { note=LinkMod.CLIENT.retryHandoff(id)?"Retrying local save only; the relay is not contacted":unavailable(id); rebuildWidgets(); });
                button(x+half+4,y+70,half,"Copy key... | 키 복사","Asks first. Copying puts the key outside Gumiho's private storage.",() -> confirmCopy(id));
                button(x,y+94,w,"Discard key... | 키 폐기","Asks first. Unavailable while saving is pending or in progress. Losing this key may prevent access to your relay membership.",
                        () -> { if(u.busy() || !settled(id)) note=unavailable(id); else confirmDiscard(id,u.state()); });
            }
            receiptFingerprint=receiptFingerprint(rows);
        } else {
            button(x,y,half,"< Previous | 이전","Browse every team member even on small screens.",() -> { memberIndex=Math.max(0,memberIndex-1); });
            button(x+half+4,y,half,"Next | 다음 >","",() -> memberIndex++);
            button(x,y+92,half,browsePings?"View: Pings | 핑":"View: Members | 멤버",
                    "Switch roster and active ping details. Names/stats are member-reported, not verified.",
                    () -> { browsePings=!browsePings; memberIndex=0; rebuildWidgets(); });
            button(x+half+4,y+92,half,"Manage | 관리","Promote, demote, remove, rotate your key, or transfer Founder with confirmations.",
                    () -> minecraft.gui.setScreen(new LinkMemberScreen(this)));
            Identity identity=LinkMod.CLIENT.identity();
            if(identity!=null && LinkPolicy.canInvite(identity.role()))
                button(x,y+116,w,"Copy single-use invite | 초대 복사","Grants MEMBER membership; never grants combat features. Clipboard contains a secret invite.",() -> {
                    note=LinkMod.CLIENT.invite(watch(null)).admitted()?"Requesting invite":"Connect first";
                });
            else button(x,y+116,w,"Invite requires Officer+ | 초대 권한 필요","Only Founder, Co-founder and Officer roles may create invitations.",() -> note="Your role cannot create invitations");
        }
        button(left()+10,top()+panelHeight()-24,86,"Keybinds | 키 설정","Change Right Alt (Link), Left Alt (ping), F8 (settings) under GUMIHO Link.",
                () -> minecraft.gui.setScreen(new net.minecraft.client.gui.screens.options.controls.KeyBindsScreen(this,minecraft.options)));
        button(width/2-50,top()+panelHeight()-24,100,"Done | 완료","",this::onClose);
    }
    private String on(boolean value) { return value?"ON":"OFF"; }
    private void field(int x,int y,int w,String hint,String value,Consumer<String> responder,boolean secret) {
        EditBox field=new EditBox(font,x,y,w,20,Component.literal(hint)); field.setMaxLength(secret?64:160);
        if(secret) field.addFormatter((s,index) -> FormattedCharSequence.forward("*".repeat(s.length()),Style.EMPTY));
        field.setHint(Component.literal(hint)); field.setValue(value); field.setResponder(responder); addRenderableWidget(field);
    }
    private void button(int x,int y,int w,String label,String help,Runnable action) {
        Button b=Button.builder(Component.literal(font.plainSubstrByWidth(label,w-8)),ignored -> { if(!busy) action.run(); })
                .bounds(x,y,w,18).tooltip(Tooltip.create(Component.literal(help.isEmpty()?label:label+"\n"+help))).build();
        addRenderableWidget(b);
    }
    private void toggle(String role,boolean location) {
        LinkMod.CLIENT.disconnect(); Sharing old=LinkMod.settings.sharing;
        List<String> loc=new ArrayList<>(old.locationRoles()), stats=new ArrayList<>(old.statsRoles());
        List<String> list=location?loc:stats; if(!list.remove(role)) list.add(role);
        LinkSettings proposed=LinkMod.settings.copy(); proposed.sharing=new Sharing(loc,stats);
        commit(proposed); rebuildWidgets();
    }
    /** Persist a proposed copy first; the active settings change only when LinkMod confirms it (or the change only narrows sharing). */
    private boolean commit(LinkSettings proposed) {
        boolean saved=LinkMod.commitSettings(proposed);
        note=saved?"Saved; reconnect to apply | 저장됨":"Not saved; check private config file. Settings unchanged unless sharing was narrowed.";
        return saved;
    }
    private void connect() {
        LinkMod.CLIENT.disconnect();
        try {
            LinkSettings proposed=LinkMod.settings.copy();
            proposed.endpoint=LinkData.endpoint(endpoint).toString();
            proposed.memberToken=LinkData.token(credential,"gl1_");
            if(commit(proposed)) { LinkMod.CLIENT.sample(LinkMod.capture(minecraft)); LinkMod.CLIENT.connect(endpoint,credential,LinkMod.settings.sharing); }
        } catch(RuntimeException ignored) { note="Use HTTPS or local 127.0.0.1, and a gl1_ member key"; }
    }
    private void provision() {
        try {
            busy=true; note="Joining / creating; please wait";
            // The received member key is persisted by LinkMod's credential sink even if this screen closes first.
            LinkMod.CLIENT.provision(endpoint,credential,name,team,watch(null));
        } catch(RuntimeException ignored) { busy=false; note="Paste gli_ invite or glb_ owner key; check relay URL"; }
    }
    /** Presentation-only observer; revoked when this screen is removed, so stale callbacks never touch a replacement. */
    private final LinkPresentation presentation=new LinkPresentation();
    private Consumer<LinkAction.Result> watch(String unused) {
        return presentation.watch(result -> {
            busy=false;
            if(result.outcome()!=LinkAction.Outcome.SUCCESS) note=result.message();
            else switch(result.type()) {
                case PROVISION -> {
                    if(result.handoff()==LinkClient.Handoff.SAVED) { credential=LinkMod.settings.memberToken; endpoint=LinkMod.settings.endpoint; note="Member key saved. Sharing OFF. Press Connect."; }
                    else note=unsaved(result.handoff());
                }
                case INVITE -> {
                    if(result.answer()!=null) {
                        minecraft.keyboardHandler.setClipboard(result.answer().get("token").getAsString());
                        note="Invite copied; share privately (10 minute expiry)";
                    } else note=result.message();
                }
                default -> note=result.message();
            }
            if(minecraft!=null && minecraft.gui.screen()==this) rebuildWidgets();
        });
    }
    /** A received key that is not the active saved key stays in memory only; it is never copied automatically. */
    static String unsaved(LinkClient.Handoff handoff) {
        return switch(handoff==null?LinkClient.Handoff.PENDING:handoff) {
            case SAVE_FAILED -> "NOT SAVED: key kept in memory only. Open the Keys tab before closing the game";
            case UNCERTAIN -> "SAVE UNCERTAIN: the private file may or may not hold the key. See the Keys tab";
            case CONFLICT -> "Key kept but NOT activated (your credentials changed meanwhile). See the Keys tab";
            default -> "Member key received; saving pending";
        };
    }
    // --- Keys tab: minimal, deliberate recovery of unresolved receipts (ledger is in memory only) ---
    private int receiptIndex; private long selectedReceipt=-1; private String receiptFingerprint="";
    private LinkClient.Unresolved selectedUnresolved(List<LinkClient.Unresolved> rows) {
        if(rows.isEmpty()) return null;
        if(selectedReceipt>=0) for(int i=0;i<rows.size();i++) if(rows.get(i).receipt().actionId()==selectedReceipt) { receiptIndex=i; return rows.get(i); }
        receiptIndex=Math.max(0,Math.min(receiptIndex,rows.size()-1));
        selectedReceipt=rows.get(receiptIndex).receipt().actionId(); return rows.get(receiptIndex);
    }
    private static String receiptFingerprint(List<LinkClient.Unresolved> rows) {
        StringBuilder b=new StringBuilder(); for(var u:rows) b.append(u.receipt().actionId()).append(':').append(u.state()).append(':').append(u.attempt()).append('|'); return b.toString();
    }
    static String describe(LinkClient.Handoff state) {
        return switch(state) {
            case PENDING -> "Waiting to be saved";
            case SAVE_FAILED -> "Save FAILED: not written to disk";
            case UNCERTAIN -> "Save UNCERTAIN: the file may or may not contain it";
            case CONFLICT -> "NOT ACTIVATED: your credentials changed after this was requested";
            case SAVED -> "Saved";
        };
    }
    static String describe(LinkClient.Unresolved u) {
        return switch(u.attempt()) {
            case QUEUED -> "Persistence pending: a save is queued";
            case EXECUTING -> "Persistence in progress: a save is running";
            case IDLE -> describe(u.state());
        };
    }
    private static boolean settled(long id) {
        for(var u:LinkMod.CLIENT.unresolvedReceipts()) if(u.receipt().actionId()==id) return !u.busy();
        return false;
    }
    private static String unavailable(long id) {
        for(var u:LinkMod.CLIENT.unresolvedReceipts()) if(u.receipt().actionId()==id)
            return u.busy()?"Persistence pending or in progress; try again when it settles":"Not available right now";
        return "That key is no longer held";
    }
    private void confirmCopy(long id) {
        minecraft.gui.setScreen(new ConfirmScreen(yes -> { minecraft.gui.setScreen(this); if(yes) {
            for(var u:LinkMod.CLIENT.unresolvedReceipts()) if(u.receipt().actionId()==id) {
                minecraft.keyboardHandler.setClipboard(u.receipt().token());
                note="Key copied. It is now outside Gumiho's private storage; clear your clipboard. Nothing was activated or connected."; }
        }},Component.literal("Copy this member key to the clipboard?"),
                Component.literal("Anyone who obtains it can act as you on the relay. It is not activated, connected or shared by copying. Only continue if you will store it privately.")));
    }
    private void confirmDiscard(long id,LinkClient.Handoff shown) {
        minecraft.gui.setScreen(new ConfirmScreen(yes -> { minecraft.gui.setScreen(this); if(yes) {
            // Revalidated at acceptance: same request id, still settled, still in the state the owner was shown.
            if(LinkMod.CLIENT.release(id,shown)) { note="Gumiho's in-memory copy was released. Nothing was revoked or undone on the relay."; selectedReceipt=-1; }
            else note=settled(id)?"The key changed while you were deciding; nothing was discarded":unavailable(id);
            rebuildWidgets();
        }},Component.literal("Discard this received key?"),
                Component.literal("Discarding releases Gumiho's in-memory copy of this credential. Its persistence may be uncertain. Losing this credential may prevent access to your relay membership.")));
    }
    @Override public void tick() {
        super.tick();
        if(page==4 && minecraft!=null && minecraft.gui.screen()==this && !receiptFingerprint(LinkMod.CLIENT.unresolvedReceipts()).equals(receiptFingerprint)) rebuildWidgets();
    }
    @Override public void removed() { presentation.revoke(); super.removed(); }
    @Override public void extractRenderState(GuiGraphicsExtractor g,int mx,int my,float partial) {
        super.extractBackground(g,mx,my,partial);
        g.fill(left(),top(),left()+panelWidth(),top()+panelHeight(),LinkMod.BACKGROUND);
        g.fill(left(),top(),left()+panelWidth(),top()+3,LinkMod.ORANGE);
        line(g,"GUMIHO Link | 구미호 · local test",top()+10,LinkMod.CREAM);
        if(width<320 || height<240) { line(g,"Lower GUI Scale to use Link settings",height/2,LinkMod.ORANGE); }
        else {
            if(page==3) {
                View v=LinkMod.CLIENT.view(); var rows=v.members();
                if(!browsePings) memberIndex=Math.max(0,Math.min(memberIndex,rows.size()-1));
                int y=top()+82;
                if(browsePings) {
                    var pings=v.pings(); memberIndex=Math.max(0,Math.min(memberIndex,pings.size()-1));
                    if(pings.isEmpty()) line(g,"No active shared pings | 공유 핑 없음",y,LinkMod.CREAM);
                    else {
                        Ping p=pings.get(memberIndex);
                        String sender=rows.stream().filter(m -> m.id().equals(p.senderId())).map(Member::name).findFirst().orElse("Teammate");
                        line(g,(memberIndex+1)+"/"+pings.size()+" "+p.kind()+" · "+sender,y,LinkMod.CREAM);
                        line(g,"XYZ "+LinkMod.point(p.position()),y+20,LinkMod.ORANGE);
                        line(g,"Expires in "+Math.max(0,(p.deadline()-System.nanoTime())/1000000000L)+"s",y+40,LinkMod.CREAM);
                    }
                } else if(rows.isEmpty()) line(g,"No roster. Connect first | 연결 필요",y,LinkMod.CREAM);
                else {
                    Member m=rows.get(memberIndex);
                    line(g,(memberIndex+1)+"/"+rows.size()+" "+m.name()+" · "+m.role(),y,LinkMod.CREAM);
                    line(g,m.online()?"Online | 접속 중":"Offline | 오프라인",y+16,LinkMod.ORANGE);
                    line(g,m.location()==null?"Location private / unavailable":"XYZ "+LinkMod.point(m.location()),y+32,LinkMod.CREAM);
                    line(g,m.stats()==null?"Stats private / unavailable":String.format(Locale.ROOT,"HP %.0f/%.0f · Food %d · Armor %s",m.stats().health(),m.stats().maxHealth(),m.stats().hunger(),m.stats().armorPercent()==null?"--":Math.round(m.stats().armorPercent())+"%"),y+48,LinkMod.CREAM);
                }
            }
            if(page==4) {
                var rows=LinkMod.CLIENT.unresolvedReceipts(); LinkClient.Unresolved u=selectedUnresolved(rows); int y=top()+82;
                if(u==null) line(g,"No unresolved received keys | 보관 중인 키 없음",y,LinkMod.CREAM);
                else {
                    line(g,(receiptIndex+1)+"/"+rows.size()+" · "+u.receipt().type()+" · request #"+u.receipt().actionId(),y,LinkMod.CREAM);
                    line(g,describe(u),y+14,LinkMod.ORANGE);
                    line(g,"Held in memory only; nothing is copied, connected or shared automatically",y+28,LinkMod.CREAM);
                }
            }
            String message=note.isEmpty()?LinkMod.CLIENT.status():note;
            if(note.startsWith("Requesting invite") || note.startsWith("Ping queued") || note.startsWith("Clear queued"))
                message=LinkMod.CLIENT.actionStatus();
            line(g,message,top()+panelHeight()-48,LinkMod.ORANGE);
            line(g,page==2?"Ping sends this point even with XYZ sharing OFF":"Private key stays out of kits/HUD exports; no auto-connect",top()+panelHeight()-36,LinkMod.CREAM);
        }
        super.extractRenderState(g,mx,my,partial);
    }
    private void line(GuiGraphicsExtractor g,String s,int y,int color) { g.centeredText(font,font.plainSubstrByWidth(s,panelWidth()-20),width/2,y,color); }
    private int panelWidth() { return Math.min(460,width-16); }
    private int panelHeight() { return Math.min(250,height-8); }
    private int left() { return (width-panelWidth())/2; }
    private int top() { return (height-panelHeight())/2; }
    @Override public void onClose() { presentation.revoke(); minecraft.gui.setScreen(parent); }
    @Override public boolean isPauseScreen() { return false; }
    @Override public void extractBackground(GuiGraphicsExtractor g,int x,int y,float tick) { }
}
