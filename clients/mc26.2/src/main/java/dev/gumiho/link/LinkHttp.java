package dev.gumiho.link;

import com.google.gson.*;
import java.io.ByteArrayOutputStream;
import java.net.*;
import java.net.http.*;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.*;
import java.util.concurrent.Flow;

/** Bounded bodies/timeouts; no redirects, proxy credentials, cookies or secret-bearing logs. */
public final class LinkHttp implements AutoCloseable {
    private final HttpClient client=HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3))
            .followRedirects(HttpClient.Redirect.NEVER).proxy(ProxySelector.of(null)).build();
    public static final class Failure extends Exception {
        public final int status;
        /** Bounded structured relay error code (lower-case letters/underscore), or empty. */
        public final String code;
        /** False when the request was refused locally and never reached the relay. */
        public final boolean delivered;
        public Failure(int status) { this(status,"",true); }
        public Failure(int status,String code,boolean delivered) {
            super("Link request failed ("+status+")"); this.status=status; this.code=code; this.delivered=delivered;
        }
    }
    /**
     * Explicit transport-phase evidence: the request was refused before anything could have been transmitted
     * (connection could not be established, request could not be built, client already closed).
     */
    public static final class NotSent extends Exception {
        public NotSent(Throwable cause) { super("Link request was not sent",cause); }
    }
    /** A 2xx answer that is oversized or not the expected JSON object; the effect of a mutation is unknown. */
    public static final class Malformed extends Exception {
        public Malformed() { super("Link response malformed"); }
    }
    private static String errorCode(byte[] body) {
        try {
            JsonElement e=JsonParser.parseString(new String(body,StandardCharsets.UTF_8));
            if(e.isJsonObject() && e.getAsJsonObject().get("error") instanceof JsonPrimitive p && p.isString()) {
                String value=p.getAsString();
                if(value.matches("[a-z_]{1,40}")) return value;
            }
        } catch(RuntimeException ignored) { }
        return "";
    }
    public JsonObject request(URI endpoint, String token, String method, String path, JsonObject body) throws Exception {
        HttpRequest.Builder b;
        try {
            b=HttpRequest.newBuilder(endpoint.resolve(path)).timeout(Duration.ofSeconds(3))
                    .header("Authorization","Bearer "+token).header("Accept","application/json");
        } catch(RuntimeException e) { throw new NotSent(e); }
        if(body==null) b.method(method,HttpRequest.BodyPublishers.noBody());
        else {
            byte[] bytes=LinkData.JSON.toJson(body).getBytes(StandardCharsets.UTF_8);
            if(bytes.length>16384) throw new Failure(413,"request_too_large",false);
            b.header("Content-Type","application/json").method(method,HttpRequest.BodyPublishers.ofByteArray(bytes));
        }
        CompletableFuture<HttpResponse<byte[]>> future;
        try { future=client.sendAsync(b.build(),info -> new LimitedBody()); }
        catch(RuntimeException e) { throw new NotSent(e); }
        HttpResponse<byte[]> response;
        try { response=future.get(4,TimeUnit.SECONDS); }
        catch(ExecutionException e) {
            future.cancel(true);
            Throwable cause=e.getCause();
            // Only a connection that could not even be established is proof of non-delivery, and only at the top level.
            if(cause instanceof ConnectException || cause instanceof HttpConnectTimeoutException) throw new NotSent(cause);
            throw cause instanceof Exception unwrapped ? unwrapped : e;
        }
        catch(Exception e) { future.cancel(true); throw e; }
        if(response.statusCode()<200 || response.statusCode()>=300) throw new Failure(response.statusCode(),errorCode(response.body()),true);
        try { return JsonParser.parseString(new String(response.body(),StandardCharsets.UTF_8)).getAsJsonObject(); }
        catch(RuntimeException e) { throw new Malformed(); }
    }
    private static final class LimitedBody implements HttpResponse.BodySubscriber<byte[]> {
        private final CompletableFuture<byte[]> done=new CompletableFuture<>();
        private final ByteArrayOutputStream bytes=new ByteArrayOutputStream();
        private Flow.Subscription subscription;
        public CompletionStage<byte[]> getBody() { return done; }
        public void onSubscribe(Flow.Subscription s) { subscription=s; s.request(1); }
        public void onNext(List<ByteBuffer> buffers) {
            for(ByteBuffer buffer:buffers) {
                if(buffer.remaining()>65536-bytes.size()) { subscription.cancel(); done.completeExceptionally(new Malformed()); return; }
                byte[] part=new byte[buffer.remaining()]; buffer.get(part); bytes.writeBytes(part);
            }
            subscription.request(1);
        }
        public void onError(Throwable error) { done.completeExceptionally(error); }
        public void onComplete() { done.complete(bytes.toByteArray()); }
    }
    public void close() { client.shutdownNow(); }
}
