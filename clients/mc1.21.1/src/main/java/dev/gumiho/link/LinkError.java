package dev.gumiho.link;

import java.util.Set;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;

/**
 * Typed classification of a failed Link request (ARCH-06). Only the HTTP status and a bounded relay
 * error code are retained; response bodies, URLs and credentials never enter these values.
 */
public final class LinkError {
    private LinkError() { }
    public enum Kind {
        /** Definitive relay refusal of this action only (validation, permission, not found, conflict). */
        ACTION_REJECTED,
        AUTHENTICATION,
        /** Epoch/sequence disagreement; the action was not executed and the session must be refreshed. */
        SESSION_REFRESH,
        /** 409 publish_context_first: session is valid but the relay holds no matching context; not executed. */
        CONTEXT_REQUIRED,
        RATE_LIMITED,
        TRANSPORT,
        /** Relay answered with a server error; the effect of a mutation is not established. */
        UNAVAILABLE,
        /** A credential-bearing mutation whose result is not established; relay authority is uncertain. */
        UNCERTAIN_CREDENTIAL,
        /** A 2xx response that could not be parsed or validated. */
        MALFORMED,
        UNKNOWN,
        /** Decided locally (cancellation, queue admission, shutdown); nothing was classified from the relay. */
        LOCAL
    }
    /**
     * Known action-local relay answers (status:code), taken from the accepted relay protocol. Anything else, including an
     * unknown code on a known status, a missing code or a malformed error body, is NOT assumed to be action-local.
     */
    static final Set<String> ACTION_LOCAL=Set.of(
            "400:context_required","400:invalid_context","400:invalid_fields","400:invalid_id","400:invalid_integer",
            "400:invalid_item","400:invalid_name","400:invalid_number","400:invalid_object","400:invalid_ping",
            "400:invalid_role","400:invalid_roles","403:forbidden","404:not_found",
            "409:cofounder_exists","409:name_in_use","409:relay_full","409:team_full","409:transfer_to_cofounder_first");
    static final Set<String> ACTION_LOCAL_RATE_LIMITS=Set.of("ping_rate_limited","too_many_invites","too_many_pings");
    /** @param delivered true when the request may have reached the relay (mutation effect not excluded). */
    public record Classified(Kind kind,int status,String code,boolean delivered) {
        /** Whether a valid connection and its cached view may be kept and no backoff applied. */
        public boolean preservesConnection() {
            return switch(kind) {
                case ACTION_REJECTED,CONTEXT_REQUIRED -> true;
                case RATE_LIMITED -> ACTION_LOCAL_RATE_LIMITS.contains(code);
                default -> false;
            };
        }
        /** Cached roster/pings must be dropped (republish first) rather than shown or restored. */
        public boolean invalidatesView() { return kind==Kind.CONTEXT_REQUIRED; }
        public LinkAction.Outcome outcome() {
            return switch(kind) {
                case ACTION_REJECTED,RATE_LIMITED -> LinkAction.Outcome.REJECTED;
                case AUTHENTICATION,SESSION_REFRESH,CONTEXT_REQUIRED -> LinkAction.Outcome.FAILED;
                case TRANSPORT -> delivered ? LinkAction.Outcome.UNKNOWN : LinkAction.Outcome.FAILED;
                case LOCAL -> LinkAction.Outcome.CANCELLED;
                default -> LinkAction.Outcome.UNKNOWN;
            };
        }
    }
    /**
     * Non-delivery is concluded only from explicit transport-phase evidence supplied by {@link LinkHttp}
     * ({@link LinkHttp.NotSent} or a Failure flagged undelivered). Exception causes are never searched: a connect
     * exception nested in another exception does not prove that nothing was transmitted.
     */
    public static Classified classify(Throwable raw,boolean credentialBearing) {
        Throwable t=raw;
        while((t instanceof ExecutionException || t instanceof CompletionException) && t.getCause()!=null) t=t.getCause();
        Classified result;
        if(t instanceof LinkHttp.Failure f) result=fromStatus(f);
        else if(t instanceof LinkHttp.NotSent) result=new Classified(Kind.TRANSPORT,0,"",false);
        else if(t instanceof LinkHttp.Malformed) result=new Classified(Kind.MALFORMED,0,"",true);
        else if(t instanceof java.io.IOException || t instanceof java.util.concurrent.TimeoutException || t instanceof InterruptedException)
            result=new Classified(Kind.TRANSPORT,0,"",true);
        else result=new Classified(Kind.UNKNOWN,0,"",true);
        // A credential-bearing mutation whose effect is not established leaves relay authority uncertain.
        if(credentialBearing && result.outcome()==LinkAction.Outcome.UNKNOWN)
            result=new Classified(Kind.UNCERTAIN_CREDENTIAL,result.status(),result.code(),true);
        return result;
    }
    private static Classified fromStatus(LinkHttp.Failure f) {
        int s=f.status; String code=f.code==null ? "" : f.code;
        if(!f.delivered) return new Classified(Kind.ACTION_REJECTED,s,code,false);
        if(s==401) return new Classified(Kind.AUTHENTICATION,s,code,true);
        if(s==409 && (code.equals("refresh_session") || code.equals("stale_sequence"))) return new Classified(Kind.SESSION_REFRESH,s,code,true);
        if(s==409 && code.equals("publish_context_first")) return new Classified(Kind.CONTEXT_REQUIRED,s,code,true);
        if(s==429) return new Classified(Kind.RATE_LIMITED,s,code,true);   // preserved only for the known action-local codes
        if(ACTION_LOCAL.contains(s+":"+code)) return new Classified(Kind.ACTION_REJECTED,s,code,true);
        if(s>=500) return new Classified(Kind.UNAVAILABLE,s,code,true);
        return new Classified(Kind.UNKNOWN,s,code,true);
    }
    /** Short player-facing text. Never includes credentials or relay response contents. */
    public static String describe(LinkAction.Result r) {
        String code=r.code().isEmpty() ? "" : " ["+r.code()+"]";
        switch(r.outcome()) {
            case SUCCESS: return "Action completed | 완료";
            case CANCELLED: return "Action cancelled before sending | 취소됨";
            case REJECTED:
                if(r.error()==Kind.LOCAL) return switch(r.code()) {
                    case "not_connected" -> "Connect first | 먼저 연결하세요";
                    case "queue_full" -> "Link is busy; try again | 잠시 후 다시 시도";
                    case "closed" -> "Link is shutting down";
                    case "receipt_capacity" -> "Unsaved Link keys are waiting; resolve them first";
                    default -> "Action not accepted";
                };
                if(r.error()==Kind.RATE_LIMITED) return "Rate limited; wait and retry"+code;
                return "Action rejected ("+r.status()+"); check role/context"+code;
            case FAILED:
                if(r.error()==Kind.AUTHENTICATION) return "Credential rejected; reconnect | 인증 실패";
                if(r.error()==Kind.SESSION_REFRESH) return "Session refreshing; try again";
                if(r.error()==Kind.CONTEXT_REQUIRED) return "Publishing your world first; try again";
                if(r.error()==Kind.UNAVAILABLE || r.error()==Kind.LOCAL) return "Not sent; Link unavailable";
                return "Action failed; request not delivered";
            default:
                if(r.error()==Kind.UNCERTAIN_CREDENTIAL)
                    return "Result unknown: your key may have changed on the relay. Reconnect to verify; do not retry blindly";
                return "Result unknown; verify before retrying";
        }
    }
}
