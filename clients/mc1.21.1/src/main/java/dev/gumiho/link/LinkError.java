package dev.gumiho.link;

import java.net.ConnectException;
import java.net.http.HttpConnectTimeoutException;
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
    /** @param delivered true when the request may have reached the relay (mutation effect not excluded). */
    public record Classified(Kind kind,int status,String code,boolean delivered) {
        /** Whether a valid connection and its cached view may be kept and no backoff applied. */
        public boolean preservesConnection() {
            return kind==Kind.ACTION_REJECTED || (kind==Kind.RATE_LIMITED && !"rate_limited".equals(code));
        }
        public LinkAction.Outcome outcome() {
            return switch(kind) {
                case ACTION_REJECTED,RATE_LIMITED -> LinkAction.Outcome.REJECTED;
                case AUTHENTICATION,SESSION_REFRESH -> LinkAction.Outcome.FAILED;
                case TRANSPORT -> delivered ? LinkAction.Outcome.UNKNOWN : LinkAction.Outcome.FAILED;
                case LOCAL -> LinkAction.Outcome.CANCELLED;
                default -> LinkAction.Outcome.UNKNOWN;
            };
        }
    }
    public static Classified classify(Throwable raw,boolean credentialBearing) {
        Throwable t=raw;
        while((t instanceof ExecutionException || t instanceof CompletionException) && t.getCause()!=null) t=t.getCause();
        Classified result;
        if(t instanceof LinkHttp.Failure f) result=fromStatus(f);
        else if(t instanceof LinkHttp.Malformed) result=new Classified(Kind.MALFORMED,0,"",true);
        else if(connectOnly(t)) result=new Classified(Kind.TRANSPORT,0,"",false);
        else if(t instanceof java.io.IOException || t instanceof java.util.concurrent.TimeoutException || t instanceof InterruptedException)
            result=new Classified(Kind.TRANSPORT,0,"",true);
        else result=new Classified(Kind.UNKNOWN,0,"",true);
        // A credential-bearing mutation whose effect is not established leaves relay authority uncertain.
        if(credentialBearing && result.outcome()==LinkAction.Outcome.UNKNOWN)
            result=new Classified(Kind.UNCERTAIN_CREDENTIAL,result.status(),result.code(),true);
        return result;
    }
    private static Classified fromStatus(LinkHttp.Failure f) {
        int s=f.status; String code=f.code;
        if(!f.delivered) return new Classified(Kind.ACTION_REJECTED,s,code,false);
        if(s==401) return new Classified(Kind.AUTHENTICATION,s,code,true);
        if(s==409) {
            // Unknown 409 codes stay conservative: refresh the session rather than assume an action-local conflict.
            boolean refresh=code.isEmpty() || code.equals("refresh_session") || code.equals("stale_sequence");
            return new Classified(refresh ? Kind.SESSION_REFRESH : Kind.ACTION_REJECTED,s,code,true);
        }
        if(s==429) return new Classified(Kind.RATE_LIMITED,s,code,true);
        if(s>=400 && s<500) return new Classified(Kind.ACTION_REJECTED,s,code,true);
        if(s>=500) return new Classified(Kind.UNAVAILABLE,s,code,true);
        return new Classified(Kind.UNKNOWN,s,code,true);
    }
    private static boolean connectOnly(Throwable t) {
        for(int depth=0;t!=null && depth<8;depth++,t=t.getCause())
            if(t instanceof ConnectException || t instanceof HttpConnectTimeoutException) return true;
        return false;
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
                    default -> "Action not accepted";
                };
                if(r.error()==Kind.RATE_LIMITED) return "Rate limited; wait and retry"+code;
                return "Action rejected ("+r.status()+"); check role/context"+code;
            case FAILED:
                if(r.error()==Kind.AUTHENTICATION) return "Credential rejected; reconnect | 인증 실패";
                if(r.error()==Kind.SESSION_REFRESH) return "Session refreshing; try again";
                if(r.error()==Kind.UNAVAILABLE || r.error()==Kind.LOCAL) return "Not sent; Link unavailable";
                return "Action failed; request not delivered";
            default:
                if(r.error()==Kind.UNCERTAIN_CREDENTIAL)
                    return "Result unknown: your key may have changed on the relay. Reconnect to verify; do not retry blindly";
                return "Result unknown; verify before retrying";
        }
    }
}
