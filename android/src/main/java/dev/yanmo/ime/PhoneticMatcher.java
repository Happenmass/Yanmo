package dev.yanmo.ime;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class PhoneticMatcher {
    static final int MAX_LEXICON_CANDIDATES = 5;

    private static final String B64_ALPHABET =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    private static final Pattern PURE_ASCII_RE = Pattern.compile("^[A-Za-z0-9 _.-]+$");
    private static final Pattern ASCII_TOKEN_RE = Pattern.compile("[A-Za-z0-9]+");
    private static final Pattern SPACE_SEP_RE = Pattern.compile("^[ \\t._-]*$");

    private final int base;
    private final int count;
    private final String[] syllables;
    private final String primary;
    private final Map<Character, List<String>> poly;

    private static final class CjkRun {
        final List<Character> chars;
        final List<List<String>> syllables;
        final List<List<String>> fuzzy;

        CjkRun(List<Character> chars, List<List<String>> syllables, List<List<String>> fuzzy) {
            this.chars = chars;
            this.syllables = syllables;
            this.fuzzy = fuzzy;
        }
    }

    private static final class LatinToken {
        final String value;
        final int start;
        final int end;

        LatinToken(String value, int start, int end) {
            this.value = value;
            this.start = start;
            this.end = end;
        }
    }

    private static final class TranscriptFeatures {
        final String raw;
        final String compactAll;
        final List<CjkRun> cjkRuns;
        final Set<String> latinWindows;

        TranscriptFeatures(String raw, String compactAll, List<CjkRun> cjkRuns, Set<String> latinWindows) {
            this.raw = raw;
            this.compactAll = compactAll;
            this.cjkRuns = cjkRuns;
            this.latinWindows = latinWindows;
        }
    }

    private static final class CandidateMatch {
        final String term;
        final String key;
        final int score;
        final int groupPriority;
        final long matchCount;
        final long lastMatchedAt;
        final long createdAt;

        CandidateMatch(String term, String key, int score, int groupPriority,
                       long matchCount, long lastMatchedAt, long createdAt) {
            this.term = term;
            this.key = key;
            this.score = score;
            this.groupPriority = groupPriority;
            this.matchCount = matchCount;
            this.lastMatchedAt = lastMatchedAt;
            this.createdAt = createdAt;
        }
    }

    PhoneticMatcher(int base, int count, String[] syllables, String primary, Map<Character, List<String>> poly) {
        this.base = base;
        this.count = count;
        this.syllables = syllables;
        this.primary = primary;
        this.poly = poly;
    }

    static PhoneticMatcher fromStream(InputStream input) throws IOException {
        try {
            String raw = new String(input.readAllBytes(), StandardCharsets.UTF_8);
            JSONObject json = new JSONObject(raw);
            int base = json.getInt("base");
            int count = json.getInt("count");
            JSONArray sylArr = json.getJSONArray("syllables");
            String[] syllables = new String[sylArr.length()];
            for (int i = 0; i < sylArr.length(); i++) {
                syllables[i] = sylArr.getString(i);
            }
            String primary = json.getString("primary");
            Map<Character, List<String>> poly = new HashMap<>();
            JSONObject polyObj = json.optJSONObject("poly");
            if (polyObj != null) {
                Iterator<String> keys = polyObj.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    if (key.length() != 1) continue;
                    JSONArray arr = polyObj.getJSONArray(key);
                    List<String> list = new ArrayList<>(arr.length());
                    for (int i = 0; i < arr.length(); i++) {
                        list.add(arr.getString(i));
                    }
                    poly.put(key.charAt(0), Collections.unmodifiableList(list));
                }
            }
            return new PhoneticMatcher(base, count, syllables, primary, poly);
        } catch (JSONException error) {
            throw new IOException("无法解析拼音映射文件。", error);
        }
    }

    static boolean isCjkChar(char ch) {
        return ch >= 0x4E00 && ch <= 0x9FFF;
    }

    static String fuzzySyllable(String syl) {
        String s = syl.toLowerCase(Locale.ROOT);
        if (s.startsWith("zh")) s = "z" + s.substring(2);
        else if (s.startsWith("ch")) s = "c" + s.substring(2);
        else if (s.startsWith("sh")) s = "s" + s.substring(2);
        if (s.startsWith("l")) s = "n" + s.substring(1);
        if (s.endsWith("ang")) s = s.substring(0, s.length() - 3) + "an";
        else if (s.endsWith("eng")) s = s.substring(0, s.length() - 3) + "en";
        else if (s.endsWith("ing")) s = s.substring(0, s.length() - 3) + "in";
        return s;
    }

    private static boolean isAsciiWordChar(char c) {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
    }

    private static boolean containsBoundedTerm(String transcript, String term, boolean caseInsensitive) {
        if (term.isEmpty()) return false;
        String start = isAsciiWordChar(term.charAt(0)) ? "(?<![A-Za-z0-9_])" : "";
        String end = isAsciiWordChar(term.charAt(term.length() - 1)) ? "(?![A-Za-z0-9_])" : "";
        int flags = caseInsensitive ? Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE : 0;
        return Pattern.compile(start + Pattern.quote(term) + end, flags).matcher(transcript).find();
    }

    private static int levenshtein(String a, String b) {
        int m = a.length();
        int n = b.length();
        if (m == 0) return n;
        if (n == 0) return m;
        int[] prev = new int[n + 1];
        int[] curr = new int[n + 1];
        for (int j = 0; j <= n; j++) prev[j] = j;
        for (int i = 1; i <= m; i++) {
            curr[0] = i;
            for (int j = 1; j <= n; j++) {
                int cost = a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1;
                curr[j] = Math.min(Math.min(prev[j] + 1, curr[j - 1] + 1), prev[j - 1] + cost);
            }
            System.arraycopy(curr, 0, prev, 0, n + 1);
        }
        return prev[n];
    }

    private static boolean sameLatinLead(String a, String b) {
        if (a.isEmpty() || b.isEmpty()) return false;
        char ac = a.charAt(0);
        char bc = b.charAt(0);
        if (ac == bc) return true;
        return "ckq".indexOf(ac) >= 0 && "ckq".indexOf(bc) >= 0;
    }

    private static Set<String> extractLatinWindows(String text) {
        Set<String> windows = new LinkedHashSet<>();
        List<LatinToken> tokens = new ArrayList<>();
        Matcher matcher = ASCII_TOKEN_RE.matcher(text);
        while (matcher.find()) {
            String val = matcher.group().toLowerCase(Locale.ROOT);
            tokens.add(new LatinToken(val, matcher.start(), matcher.end()));
            windows.add(val);
        }
        for (int i = 0; i < tokens.size(); i++) {
            if (i + 1 < tokens.size()
                    && SPACE_SEP_RE.matcher(text.substring(tokens.get(i).end, tokens.get(i + 1).start)).matches()) {
                windows.add(tokens.get(i).value + tokens.get(i + 1).value);
                if (i + 2 < tokens.size()
                        && SPACE_SEP_RE.matcher(text.substring(tokens.get(i + 1).end, tokens.get(i + 2).start)).matches()) {
                    windows.add(tokens.get(i).value + tokens.get(i + 1).value + tokens.get(i + 2).value);
                }
            }
        }
        return windows;
    }

    private static String compactMixed(String text) {
        return text.toLowerCase(Locale.ROOT).replaceAll("[\\s._-]+", "");
    }

    private static boolean hasIntersection(List<String> a, List<String> b) {
        for (String x : a) {
            if (b.contains(x)) return true;
        }
        return false;
    }

    private static boolean shareInitialOrFinal(List<String> a, List<String> b) {
        for (String sa : a) {
            for (String sb : b) {
                if (sa.isEmpty() || sb.isEmpty()) continue;
                if (sa.charAt(0) == sb.charAt(0)) return true;
                if (sa.length() >= 2 && sb.length() >= 2
                        && sa.substring(sa.length() - 2).equals(sb.substring(sb.length() - 2))) {
                    return true;
                }
            }
        }
        return false;
    }

    private List<String> lookupSyllables(char ch) {
        List<String> polyList = poly.get(ch);
        if (polyList != null && !polyList.isEmpty()) return polyList;
        int code = ch - base;
        if (code < 0 || code >= count) return Collections.emptyList();
        int hi = B64_ALPHABET.indexOf(primary.charAt(code * 2));
        int lo = B64_ALPHABET.indexOf(primary.charAt(code * 2 + 1));
        if (hi < 0 || lo < 0) return Collections.emptyList();
        int idx = hi * 64 + lo;
        String syl = idx > 0 && idx < syllables.length ? syllables[idx] : "";
        return syl.isEmpty() ? Collections.emptyList() : Collections.singletonList(syl);
    }

    private TranscriptFeatures extractFeatures(String transcript) {
        List<CjkRun> cjkRuns = new ArrayList<>();
        List<Character> chars = new ArrayList<>();
        List<List<String>> syls = new ArrayList<>();
        List<List<String>> fuzzy = new ArrayList<>();
        for (int i = 0; i < transcript.length(); i++) {
            char ch = transcript.charAt(i);
            if (isCjkChar(ch)) {
                List<String> s = lookupSyllables(ch);
                chars.add(ch);
                syls.add(s);
                List<String> f = new ArrayList<>(s.size());
                for (String item : s) {
                    String fs = fuzzySyllable(item);
                    if (!f.contains(fs)) f.add(fs);
                }
                fuzzy.add(f);
            } else if (!chars.isEmpty()) {
                cjkRuns.add(new CjkRun(chars, syls, fuzzy));
                chars = new ArrayList<>();
                syls = new ArrayList<>();
                fuzzy = new ArrayList<>();
            }
        }
        if (!chars.isEmpty()) {
            cjkRuns.add(new CjkRun(chars, syls, fuzzy));
        }
        return new TranscriptFeatures(
                transcript,
                compactMixed(transcript),
                cjkRuns,
                extractLatinWindows(transcript));
    }

    private static boolean isExactEverywhere(String term, List<String> nonEmpty) {
        boolean ascii = PURE_ASCII_RE.matcher(term).matches();
        for (String t : nonEmpty) {
            if (ascii) {
                if (!containsBoundedTerm(t, term, false)) return false;
            } else {
                if (!t.contains(term)) return false;
            }
        }
        return true;
    }

    private int scoreCjkProbe(String probe, List<TranscriptFeatures> features) {
        int len = probe.length();
        if (len < 2) return 0;
        List<List<String>> probeSyls = new ArrayList<>(len);
        List<List<String>> probeFuzzy = new ArrayList<>(len);
        for (int i = 0; i < len; i++) {
            List<String> s = lookupSyllables(probe.charAt(i));
            if (s.isEmpty()) return 0;
            probeSyls.add(s);
            List<String> f = new ArrayList<>(s.size());
            for (String item : s) {
                String fs = fuzzySyllable(item);
                if (!f.contains(fs)) f.add(fs);
            }
            probeFuzzy.add(f);
        }

        int best = 0;
        for (TranscriptFeatures feat : features) {
            for (CjkRun run : feat.cjkRuns) {
                if (run.chars.size() < len) continue;
                for (int start = 0; start <= run.chars.size() - len; start++) {
                    int exactCount = 0;
                    int fuzzyCount = 0;
                    int missIdx = -1;
                    int missCount = 0;
                    for (int i = 0; i < len; i++) {
                        List<String> winExact = run.syllables.get(start + i);
                        if (winExact.isEmpty()) {
                            missCount += 2;
                            break;
                        }
                        if (hasIntersection(winExact, probeSyls.get(i))) {
                            exactCount++;
                            fuzzyCount++;
                        } else if (hasIntersection(run.fuzzy.get(start + i), probeFuzzy.get(i))) {
                            fuzzyCount++;
                        } else {
                            missCount++;
                            missIdx = i;
                            if (missCount > 1) break;
                        }
                    }
                    if (missCount == 0 && exactCount == len) {
                        return 100;
                    }
                    if (missCount == 0 && fuzzyCount == len) {
                        int nonExact = len - exactCount;
                        int limit = len == 2 ? 1 : 2;
                        if (nonExact <= limit) {
                            best = Math.max(best, len >= 3 && nonExact == 1 ? 85 : 82);
                        }
                    } else if (len >= 3 && missCount == 1 && missIdx >= 0) {
                        if (shareInitialOrFinal(run.syllables.get(start + missIdx), probeSyls.get(missIdx))) {
                            best = Math.max(best, 72);
                        }
                    }
                }
            }
        }
        return best;
    }

    private int scoreLatinProbe(String probe, List<TranscriptFeatures> features) {
        String compact = probe.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]", "");
        if (compact.length() < 3) return 0;
        int best = 0;
        for (TranscriptFeatures feat : features) {
            for (String w : feat.latinWindows) {
                if (w.equals(compact)) return 98;
                if (w.length() < 3 || Math.abs(w.length() - compact.length()) > 2) continue;
                int d = levenshtein(w, compact);
                if (compact.length() >= 4 && compact.length() <= 5) {
                    if (d == 1 && sameLatinLead(w, compact)) best = Math.max(best, 76);
                } else if (compact.length() >= 6 && compact.length() <= 9) {
                    if (d == 1 || (d == 2 && w.charAt(0) == compact.charAt(0))) best = Math.max(best, 74);
                } else if (compact.length() >= 10) {
                    if (d <= 2 && w.charAt(0) == compact.charAt(0)) best = Math.max(best, 72);
                }
            }
        }
        return best;
    }

    private int scoreMixedProbe(String probe, List<TranscriptFeatures> features) {
        String compact = compactMixed(probe);
        StringBuilder cjkOnly = new StringBuilder();
        for (int i = 0; i < probe.length(); i++) {
            char ch = probe.charAt(i);
            if (isCjkChar(ch)) cjkOnly.append(ch);
        }
        String latinOnly = probe.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]", "");
        int best = 0;
        for (TranscriptFeatures feat : features) {
            if (compact.length() >= 3 && feat.compactAll.contains(compact)) {
                return 96;
            }
        }
        if (cjkOnly.length() >= 2 && latinOnly.length() >= 2) {
            int cjkScore = scoreCjkProbe(cjkOnly.toString(), features);
            if (cjkScore == 100) {
                for (TranscriptFeatures feat : features) {
                    if (feat.latinWindows.contains(latinOnly)) {
                        best = Math.max(best, 88);
                        break;
                    }
                }
            }
        }
        return best;
    }

    private static boolean allCjk(String text) {
        if (text.isEmpty()) return false;
        for (int i = 0; i < text.length(); i++) {
            if (!isCjkChar(text.charAt(i))) return false;
        }
        return true;
    }

    private int scoreProbe(String probe, List<TranscriptFeatures> features, boolean isAlias) {
        String clean = probe.trim();
        if (clean.isEmpty()) return 0;
        if (isAlias) {
            boolean ascii = PURE_ASCII_RE.matcher(clean).matches();
            for (TranscriptFeatures feat : features) {
                boolean hit = ascii
                        ? containsBoundedTerm(feat.raw, clean, true)
                        : feat.raw.contains(clean);
                if (hit) return 105;
            }
        }
        int score;
        if (allCjk(clean)) {
            score = scoreCjkProbe(clean, features);
        } else if (PURE_ASCII_RE.matcher(clean).matches()) {
            score = scoreLatinProbe(clean, features);
        } else {
            score = scoreMixedProbe(clean, features);
        }
        return score > 0 && isAlias ? score + 5 : score;
    }

    List<String> recall(List<String> transcripts, List<Lexicon.Entry> lexicon, String category) {
        if (transcripts == null || transcripts.isEmpty() || lexicon == null || lexicon.isEmpty()) {
            return Collections.emptyList();
        }
        List<String> nonEmpty = new ArrayList<>(transcripts.size());
        for (String t : transcripts) {
            if (t != null && !t.trim().isEmpty()) nonEmpty.add(t);
        }
        if (nonEmpty.isEmpty()) return Collections.emptyList();

        String activeGroup = Lexicon.normalizeGroup(category);
        List<TranscriptFeatures> features = new ArrayList<>(nonEmpty.size());
        for (String t : nonEmpty) features.add(extractFeatures(t));

        Map<String, CandidateMatch> bestByKey = new LinkedHashMap<>();
        for (Lexicon.Entry entry : lexicon) {
            String term = entry.term == null ? "" : entry.term.trim();
            String key = Lexicon.termKey(term);
            if (key.isEmpty()) continue;
            if (isExactEverywhere(term, nonEmpty)) continue;

            int bestScore = scoreProbe(term, features, false);
            for (String alias : entry.aliases) {
                if (alias != null) {
                    bestScore = Math.max(bestScore, scoreProbe(alias, features, true));
                }
            }
            if (bestScore <= 0) continue;

            String entryGroup = Lexicon.normalizeGroup(entry.group);
            int groupPriority = !Lexicon.GLOBAL.equals(activeGroup) && entryGroup.equals(activeGroup)
                    ? 2
                    : (Lexicon.GLOBAL.equals(entryGroup) ? 1 : 0);

            CandidateMatch prev = bestByKey.get(key);
            if (prev == null
                    || bestScore > prev.score
                    || (bestScore == prev.score && (groupPriority > prev.groupPriority
                    || (groupPriority == prev.groupPriority && (entry.matchCount > prev.matchCount
                    || (entry.matchCount == prev.matchCount && (entry.lastMatchedAt > prev.lastMatchedAt
                    || (entry.lastMatchedAt == prev.lastMatchedAt && entry.createdAt > prev.createdAt)))))))) {
                bestByKey.put(key, new CandidateMatch(
                        term, key, bestScore, groupPriority,
                        entry.matchCount, entry.lastMatchedAt, entry.createdAt));
            }
        }

        List<CandidateMatch> ranked = new ArrayList<>(bestByKey.values());
        ranked.sort((a, b) -> {
            int cmp = Integer.compare(b.score, a.score);
            if (cmp != 0) return cmp;
            cmp = Integer.compare(b.groupPriority, a.groupPriority);
            if (cmp != 0) return cmp;
            cmp = Long.compare(b.matchCount, a.matchCount);
            if (cmp != 0) return cmp;
            cmp = Long.compare(b.lastMatchedAt, a.lastMatchedAt);
            if (cmp != 0) return cmp;
            cmp = Long.compare(b.createdAt, a.createdAt);
            if (cmp != 0) return cmp;
            return a.key.compareTo(b.key);
        });

        int limit = Math.min(MAX_LEXICON_CANDIDATES, ranked.size());
        List<String> out = new ArrayList<>(limit);
        for (int i = 0; i < limit; i++) out.add(ranked.get(i).term);
        return out;
    }
}
