package dev.yanmo.ime;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLConnection;
import java.net.URLStreamHandler;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

public final class PolishContract {
    private static int requests;
    private static String sent;
    private static String status = "stop";
    private static String content = "  中文原样保留。\nMixed 中文 and English!\n";
    private static int responseCode = 200;

    public static void main(String[] args) throws Exception {
        URL.setURLStreamHandlerFactory(protocol -> "https".equals(protocol) ? new URLStreamHandler() {
            @Override
            protected URLConnection openConnection(URL url) {
                requests++;
                return new FixtureConnection(url);
            }
        } : null);
        Path output = Path.of(args[0]);
        String original = args[1];
        String app = args[2];
        List<Lexicon.Entry> terms = List.of(
                new Lexicon.Entry("1", "项目晨星", Lexicon.GLOBAL, 0, 0, 0),
                new Lexicon.Entry("2", "ChatGPT", Lexicon.AI_TOOLS, 0, 0, 0));
        EditorContext editor = EditorContext.of("前".repeat(310), "后".repeat(310));
        Polish.PromptAsset prompt = () -> Files.newInputStream(Path.of("engine/polish.txt"));
        Polish.PromptAsset styles = () -> Files.newInputStream(Path.of("engine/polish-styles.json"));
        JSONObject expectedStyles = new JSONObject(Files.readString(Path.of("engine/polish-styles.json")));
        expectFailure(() -> Polish.generate(Map.of(), () -> {
            throw new AssertionError("Disabled configuration tried to read the prompt");
        }, () -> {
            throw new AssertionError("Disabled configuration tried to read polish-styles.json");
        }, original, app, Lexicon.AI_TOOLS, editor, terms));
        check(requests == 0, "Disabled configuration sent a request");

        Map<String, ?> generic = config("https://text.example.test/v1/");
        Map<String, ?> deepseek = config("https://api.deepseek.com/v1");
        check(content.equals(Polish.generate(generic, prompt, styles, original, app, Lexicon.AI_TOOLS, editor, terms)), "Changed mixed-language response");
        JSONObject genericPayload = new JSONObject(new JSONObject(sent).getJSONArray("messages").getJSONObject(1).getString("content"));
        check(!genericPayload.getJSONObject("AUDIO_CONTEXT").has("lexicon"), "Text API must not receive lexicon entries");
        check(!genericPayload.getJSONObject("AUDIO_CONTEXT").has("lexicon_candidates"), "Unmatched utterance must omit lexicon_candidates");
        Files.writeString(output.resolve("generic.json"), sent);
        content = "我想预约周四下午三点。";
        check(content.equals(Polish.generate(deepseek, prompt, styles, original, app, Lexicon.GLOBAL, EditorContext.EMPTY, List.of())), "Changed Chinese response");
        Files.writeString(output.resolve("deepseek.json"), sent);

        List<Lexicon.Entry> recallTerms = List.of(
                new Lexicon.Entry("1", "言墨", Lexicon.AI_TOOLS, 20, 0, 0),
                new Lexicon.Entry("2", "项目晨星", Lexicon.GLOBAL, 0, 0, 0));
        Polish.generate(generic, prompt, styles, "我觉得我们研墨这个效果还需要优化。", app,
                Lexicon.AI_TOOLS, EditorContext.EMPTY, recallTerms);
        JSONObject recalledPayload = new JSONObject(new JSONObject(sent).getJSONArray("messages").getJSONObject(1).getString("content"));
        JSONArray recalledCandidates = recalledPayload.getJSONObject("AUDIO_CONTEXT").getJSONArray("lexicon_candidates");
        check(recalledCandidates.length() == 1 && "言墨".equals(recalledCandidates.getString(0)),
                "Expected lexicon_candidates=[\"言墨\"] on homophone hit");
        Files.writeString(output.resolve("recalled.json"), sent);

        status = "length";
        expectFailure(() -> Polish.generate(generic, prompt, styles, original, app, Lexicon.AI_TOOLS, editor, terms));
        status = "stop";
        content = "   ";
        expectFailure(() -> Polish.generate(generic, prompt, styles, original, app, Lexicon.AI_TOOLS, editor, terms));
        content = null;
        expectFailure(() -> Polish.generate(generic, prompt, styles, original, app, Lexicon.AI_TOOLS, editor, terms));
        responseCode = 401;
        expectFailure(() -> Polish.generate(generic, prompt, styles, original, app, Lexicon.AI_TOOLS, editor, terms));
        responseCode = 302;
        expectFailure(() -> Polish.generate(generic, prompt, styles, original, app, Lexicon.AI_TOOLS, editor, terms));
        check(requests == 8, "Unexpected extra or missing request");

        responseCode = 200;
        content = "[\"沈砚\",\"沈砚\",\"原话\",\"无关\"]";
        List<String> learned = Polish.correctionTerms(generic,
                () -> Files.newInputStream(Path.of("engine/correction-terms.txt")),
                "原话是沈燕", "原话是沈砚", "原话是沈燕");
        check(List.of("沈砚").equals(learned), "Correction candidate validation differs");
        JSONObject request = new JSONObject(sent);
        JSONArray messages = request.getJSONArray("messages");
        check(messages.getJSONObject(0).getString("content").equals(Files.readString(Path.of("engine/correction-terms.txt"))),
                "Correction extraction did not use the shared system prompt");
        JSONObject pair = new JSONObject(messages.getJSONObject(1).getString("content"));
        check(pair.length() == 2 && pair.getString("CORRECTED").equals("原话是沈砚"), "Unexpected correction data");
        check(CorrectionWindow.replacement("跟沈燕开会", "跟沈砚开会").equals("跟沈砚开会"), "replacement was missed");
        check(CorrectionWindow.replacement("跟沈燕开会", "跟沈燕开会。下午继续") == null, "continuation was learned");
        check(CorrectionWindow.replacement("跟沈燕开会", "跟沈燕开会！") == null, "punctuation was learned");
        check(CorrectionWindow.replacement("跟沈燕开会", "跟沈燕") == null, "deletion was learned");

        // Per-app auto-routing with single unified polish-styles.json contract across all models
        check(Lexicon.MESSAGING.equals(Lexicon.applicationGroup("com.tencent.mm")), "Lexicon group mismatch for WeChat");
        check(Lexicon.DOCUMENT.equals(Lexicon.applicationGroup("md.obsidian")), "Lexicon group mismatch for Obsidian");
        check(Lexicon.EMAIL.equals(Lexicon.applicationGroup("com.google.android.gm")), "Lexicon group mismatch for Gmail");
        check(Lexicon.AI_TOOLS.equals(Lexicon.applicationGroup("com.openai.chatgpt")), "Lexicon group mismatch for ChatGPT");
        check(Lexicon.GLOBAL.equals(Lexicon.applicationGroup("com.unknown.app")), "Lexicon group mismatch for unknown app");
        check("messaging".equals(Polish.applicationCategory("com.tencent.mm")), "WeChat category mismatch");
        check("document".equals(Polish.applicationCategory("md.obsidian")), "Obsidian category mismatch");
        check("email".equals(Polish.applicationCategory("com.google.android.gm")), "Gmail category mismatch");
        check("ai_tools".equals(Polish.applicationCategory("com.openai.chatgpt")), "ChatGPT category mismatch");
        check("general".equals(Polish.applicationCategory("com.unknown.app")), "Unknown app category mismatch");

        content = "测试结果";
        Map<String, Object> deepseekAuto = new java.util.HashMap<>(config("https://api.deepseek.com/v1"));
        Polish.generate(deepseekAuto, prompt, styles, "其实今天先这样吧", "com.tencent.mm",
                Polish.applicationCategory("com.tencent.mm"), EditorContext.EMPTY, List.of());
        JSONObject imGeneral = new JSONObject(new JSONObject(sent).getJSONArray("messages").getJSONObject(1).getString("content"));
        JSONArray imCategories = imGeneral.getJSONObject("AUDIO_CONTEXT").getJSONObject("application").getJSONArray("categories");
        check(imCategories.length() == 1 && "messaging".equals(imCategories.getString(0)),
                "Messaging category missing");
        check(expectedStyles.getString("即时消息").equals(imGeneral.getString("INSTRUCTION")),
                "General model did not receive unified IM instruction");

        Map<String, Object> specializedAuto = new java.util.HashMap<>(Map.of(
                "enabled", true, "endpoint", "https://text.example.test/v1/", "model", "yanmo-correct-4b-cot"));
        Polish.generate(specializedAuto, prompt, styles, "其实今天先这样吧", "com.tencent.mm",
                Polish.applicationCategory("com.tencent.mm"), EditorContext.EMPTY, List.of());
        JSONObject imSpecialized = new JSONObject(new JSONObject(sent).getJSONArray("messages").getJSONObject(1).getString("content"));
        check(expectedStyles.getString("即时消息").equals(imSpecialized.getString("INSTRUCTION")),
                "Specialized model did not receive unified IM instruction");

        Polish.generate(deepseekAuto, prompt, styles, "本次修复两个问题", "md.obsidian",
                Polish.applicationCategory("md.obsidian"), EditorContext.EMPTY, List.of());
        JSONObject docGeneral = new JSONObject(new JSONObject(sent).getJSONArray("messages").getJSONObject(1).getString("content"));
        check(expectedStyles.getString("文档段落").equals(docGeneral.getString("INSTRUCTION")),
                "General model did not receive unified document instruction");

        Polish.generate(specializedAuto, prompt, styles, "本次修复两个问题", "md.obsidian",
                Polish.applicationCategory("md.obsidian"), EditorContext.EMPTY, List.of());
        JSONObject docSpecialized = new JSONObject(new JSONObject(sent).getJSONArray("messages").getJSONObject(1).getString("content"));
        check(expectedStyles.getString("文档段落").equals(docSpecialized.getString("INSTRUCTION")),
                "Specialized model did not receive unified document instruction");

        Map<String, Object> manualNatural = new java.util.HashMap<>(deepseekAuto);
        manualNatural.put("style", Polish.STYLE_NATURAL);
        Polish.generate(manualNatural, prompt, styles, "其实今天先这样吧", "com.tencent.mm",
                Polish.applicationCategory("com.tencent.mm"), EditorContext.EMPTY, List.of());
        JSONObject overrideNatural = new JSONObject(new JSONObject(sent).getJSONArray("messages").getJSONObject(1).getString("content"));
        check("".equals(overrideNatural.getString("INSTRUCTION")), "Manual natural style failed to override messaging category");

        Map<String, Object> manualIm = new java.util.HashMap<>(deepseekAuto);
        manualIm.put("style", Polish.STYLE_MESSAGE);
        Polish.generate(manualIm, prompt, styles, "帮我看看这个报错", "com.openai.chatgpt",
                Polish.applicationCategory("com.openai.chatgpt"), EditorContext.EMPTY, List.of());
        JSONObject overrideIm = new JSONObject(new JSONObject(sent).getJSONArray("messages").getJSONObject(1).getString("content"));
        JSONArray overrideImCategories = overrideIm.getJSONObject("AUDIO_CONTEXT").getJSONObject("application").getJSONArray("categories");
        check(overrideImCategories.length() == 1 && "ai_tools".equals(overrideImCategories.getString(0)),
                "ai_tools category lost on manual IM override");
        check(expectedStyles.getString("即时消息").equals(overrideIm.getString("INSTRUCTION")),
                "Manual IM override failed on ai_tools");
    }

    private static Map<String, ?> config(String endpoint) {
        return Map.of("enabled", true, "endpoint", endpoint, "model", "contract-fixture");
    }

    private interface Call {
        void run() throws Exception;
    }

    private static void expectFailure(Call call) throws Exception {
        try {
            call.run();
            throw new AssertionError("Expected an error with no replacement text");
        } catch (Polish.Failure expected) {
            check(!expected.getMessage().isEmpty(), "Expected readable error");
        }
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static final class FixtureConnection extends HttpURLConnection {
        private final ByteArrayOutputStream request = new ByteArrayOutputStream();

        FixtureConnection(URL url) {
            super(url);
            check("/v1/chat/completions".equals(url.getPath()), "Wrong completions path");
        }

        @Override public void connect() {}
        @Override public void disconnect() {}
        @Override public boolean usingProxy() { return false; }
        @Override public OutputStream getOutputStream() { return request; }

        @Override
        public int getResponseCode() {
            check("POST".equals(getRequestMethod()), "Wrong request method");
            check(!getInstanceFollowRedirects(), "Unexpected redirect behavior");
            check(getRequestProperty("Content-Type").startsWith("application/json"), "Wrong content type");
            sent = request.toString(StandardCharsets.UTF_8);
            return PolishContract.responseCode;
        }

        @Override
        public InputStream getInputStream() throws IOException {
            try {
                JSONObject message = new JSONObject().put("content", content == null ? JSONObject.NULL : content);
                JSONObject choice = new JSONObject().put("finish_reason", status).put("message", message);
                byte[] bytes = new JSONObject().put("choices", new JSONArray().put(choice))
                        .toString().getBytes(StandardCharsets.UTF_8);
                return new ByteArrayInputStream(bytes);
            } catch (Exception failure) {
                throw new IOException(failure);
            }
        }
    }
}
