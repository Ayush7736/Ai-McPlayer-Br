package dev.zyro.voicebridge;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import de.maxhenkel.voicechat.api.BukkitVoicechatService;
import de.maxhenkel.voicechat.api.EntityAudioChannel;
import de.maxhenkel.voicechat.api.VoicechatPlugin;
import de.maxhenkel.voicechat.api.VoicechatServerApi;
import de.maxhenkel.voicechat.api.audiochannel.AudioChannel;
import de.maxhenkel.voicechat.api.audio.AudioPlayer;
import de.maxhenkel.voicechat.api.events.VoicechatServerStartedEvent;
import org.bukkit.Bukkit;
import org.bukkit.entity.Player;
import org.bukkit.plugin.java.JavaPlugin;

import javax.sound.sampled.AudioFormat;
import javax.sound.sampled.AudioInputStream;
import javax.sound.sampled.AudioSystem;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class ZyroVoiceBridgePlugin extends JavaPlugin {
    private volatile VoicechatServerApi voiceApi;
    private HttpServer httpServer;
    private ExecutorService httpExecutor;
    private String token;
    private float voiceDistance;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        token = getConfig().getString("token", "");
        voiceDistance = (float) getConfig().getDouble("voice-distance", 32.0);
        if (token.length() < 24) {
            getLogger().severe("Set a random config token of at least 24 characters. Voice bridge disabled.");
            getServer().getPluginManager().disablePlugin(this);
            return;
        }

        BukkitVoicechatService service = getServer().getServicesManager().load(BukkitVoicechatService.class);
        if (service == null) {
            getLogger().severe("Simple Voice Chat API was not found. Install Simple Voice Chat first.");
            getServer().getPluginManager().disablePlugin(this);
            return;
        }
        service.registerPlugin(new VoicechatPlugin() {
            @Override
            public String getPluginId() {
                return "zyro_voice_bridge";
            }

            @Override
            public void registerEvents(de.maxhenkel.voicechat.api.events.EventRegistration registration) {
                registration.registerEvent(VoicechatServerStartedEvent.class,
                    event -> voiceApi = event.getVoicechat());
            }
        });
        startHttpServer();
    }

    private void startHttpServer() {
        try {
            String bind = getConfig().getString("bind-address", "127.0.0.1");
            int port = getConfig().getInt("port", 8765);
            httpServer = HttpServer.create(new InetSocketAddress(bind, port), 0);
            httpExecutor = Executors.newFixedThreadPool(2);
            httpServer.setExecutor(httpExecutor);
            httpServer.createContext("/v1/speak", this::handleSpeak);
            httpServer.start();
            getLogger().info("Voice bridge listening on " + bind + ":" + port);
        } catch (IOException error) {
            getLogger().severe("Could not start voice bridge: " + error.getMessage());
            getServer().getPluginManager().disablePlugin(this);
        }
    }

    private void handleSpeak(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, "method not allowed");
            return;
        }
        String supplied = exchange.getRequestHeaders().getFirst("Authorization");
        if (!constantTimeEquals("Bearer " + token, supplied == null ? "" : supplied)) {
            respond(exchange, 401, "unauthorized");
            return;
        }
        if (voiceApi == null) {
            respond(exchange, 503, "Simple Voice Chat is not ready");
            return;
        }

        String botName = exchange.getRequestHeaders().getFirst("X-Zyro-Bot");
        int sampleRate;
        try {
            sampleRate = Integer.parseInt(exchange.getRequestHeaders().getFirst("X-Zyro-Sample-Rate"));
        } catch (Exception ignored) {
            respond(exchange, 400, "invalid sample rate");
            return;
        }
        if (botName == null || botName.isBlank() || !(sampleRate == 24000 || sampleRate == 48000)) {
            respond(exchange, 400, "bot name and 24000/48000 sample rate are required");
            return;
        }

        byte[] body = readLimited(exchange, 1_500_000);
        if (body == null || body.length < 2 || (body.length & 1) != 0) {
            respond(exchange, 413, "invalid or oversized PCM body");
            return;
        }
        short[] audio;
        try {
            audio = resamplePcm16(body, sampleRate, 48000);
        } catch (Exception error) {
            respond(exchange, 400, "invalid PCM audio");
            return;
        }

        Bukkit.getScheduler().runTask(this, () -> playFromBot(botName, audio));
        respond(exchange, 202, "queued");
    }

    private void playFromBot(String botName, short[] audio) {
        Player player = Bukkit.getPlayerExact(botName);
        VoicechatServerApi api = voiceApi;
        if (player == null || !player.isOnline() || api == null) {
            getLogger().fine("Skipped voice playback; bot is not online: " + botName);
            return;
        }
        try {
            EntityAudioChannel channel = api.createEntityAudioChannel(
                UUID.randomUUID(), api.fromEntity(player)
            );
            if (channel == null) return;
            channel.setDistance(voiceDistance);
            AudioPlayer audioPlayer = api.createAudioPlayer(channel, api.createEncoder(), audio);
            audioPlayer.setOnStopped(channel::flush);
            audioPlayer.startPlaying();
        } catch (Exception error) {
            getLogger().warning("Voice playback failed for " + botName + ": " + error.getMessage());
        }
    }

    private static short[] resamplePcm16(byte[] pcm, int fromRate, int toRate) {
        int sourceCount = pcm.length / 2;
        short[] source = new short[sourceCount];
        for (int i = 0; i < sourceCount; i++) {
            source[i] = (short) ((pcm[i * 2] & 0xff) | (pcm[i * 2 + 1] << 8));
        }
        if (fromRate == toRate) return source;
        int targetCount = Math.max(1, (int) Math.round(sourceCount * (double) toRate / fromRate));
        short[] target = new short[targetCount];
        for (int i = 0; i < targetCount; i++) {
            double sourcePosition = i * (double) fromRate / toRate;
            int left = Math.min(sourceCount - 1, (int) sourcePosition);
            int right = Math.min(sourceCount - 1, left + 1);
            double fraction = sourcePosition - left;
            target[i] = (short) Math.round(source[left] * (1.0 - fraction) + source[right] * fraction);
        }
        return target;
    }

    private static byte[] readLimited(HttpExchange exchange, int maxBytes) throws IOException {
        try (var input = exchange.getRequestBody(); var output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int total = 0;
            int read;
            while ((read = input.read(buffer)) != -1) {
                total += read;
                if (total > maxBytes) return null;
                output.write(buffer, 0, read);
            }
            return output.toByteArray();
        }
    }

    private static boolean constantTimeEquals(String expected, String actual) {
        return MessageDigest.isEqual(
            expected.getBytes(StandardCharsets.UTF_8),
            actual.getBytes(StandardCharsets.UTF_8)
        );
    }

    private static void respond(HttpExchange exchange, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
        exchange.sendResponseHeaders(status, bytes.length);
        try (var output = exchange.getResponseBody()) {
            output.write(bytes);
        }
    }

    @Override
    public void onDisable() {
        if (httpServer != null) httpServer.stop(0);
        if (httpExecutor != null) httpExecutor.shutdownNow();
    }
}
