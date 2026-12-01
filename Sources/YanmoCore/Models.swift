import Foundation

/// Carbon modifier bits are persisted; FN uses the secondary-function bit and
/// is dispatched by the event tap, never registered as a Carbon hotkey.
public struct InputShortcut: Codable, Equatable, Identifiable {
    public static let functionModifier: UInt32 = 1 << 23
    private static let modifierBits: [UInt16: UInt32] = [59: 4096, 62: 4096, 56: 512, 60: 512, 58: 2048, 61: 2048, 55: 256, 54: 256]
    public var id: String {
        if let keys = modifierKeys, keys.contains(63) { return Self.modifierOnly(Set(keys)).id }
        return modifierKeys.map { "mod:" + $0.sorted().map(String.init).joined(separator: "+") } ?? "\(keyCode):\(modifiers)"
    }
    public var keyCode: UInt32
    public var modifiers: UInt32
    public var keyLabel: String
    public var modifierKeys: [UInt16]?
    // macOS may consume Control+Space before it reaches AppKit/Carbon.
    public var usesFn: Bool { keyCode == 63 || modifiers & Self.functionModifier != 0 || modifierKeys?.contains(63) == true }
    public var needsEventTap: Bool { usesFn || modifierKeys != nil || (keyCode == 49 && modifiers == 4096) }
    public init(keyCode: UInt32, modifiers: UInt32, keyLabel: String) {
        self.keyCode = keyCode; self.modifiers = modifiers; self.keyLabel = keyLabel
    }
    public static func modifierOnly(_ keys: Set<UInt16>) -> InputShortcut {
        if keys.contains(63) {
            return InputShortcut(keyCode: 63, modifiers: keys.reduce(0) { $0 | (modifierBits[$1] ?? 0) }, keyLabel: "FN")
        }
        var result = InputShortcut(keyCode: 0, modifiers: 0, keyLabel: keys.sorted().compactMap { ModifierChord.names[$0] }.joined(separator: " + "))
        result.modifierKeys = keys.sorted()
        return result
    }
    public static let fn = InputShortcut(keyCode: 63, modifiers: 0, keyLabel: "FN")
    public static let standard = InputShortcut(keyCode: 49, modifiers: 4096 | 2048, keyLabel: "Space")
    public static let defaults = [fn]
    public var isFn: Bool { modifierKeys == nil && keyCode == 63 && modifiers == 0 }
    public var label: String {
        if let keys = modifierKeys {
            if keys.contains(63) { return Self.modifierOnly(Set(keys)).label }
            return keys.sorted().compactMap { ModifierChord.names[$0] }.joined(separator: " + ")
        }
        return [usesFn ? "FN" : "", modifiers & 4096 != 0 ? "Control" : "",
                modifiers & 2048 != 0 ? "Option" : "", modifiers & 256 != 0 ? "Command" : "",
                modifiers & 512 != 0 ? "Shift" : "", keyCode == 63 ? "" : keyCode == 49 ? "空格" : keyLabel]
            .filter { !$0.isEmpty }.joined(separator: " + ")
    }
    public var validationError: String? {
        if keyCode > 127 || modifiers & ~(6912 | Self.functionModifier) != 0 || (keyCode == 63 && modifiers & Self.functionModifier != 0) { return "快捷键配置无效。" }
        if let keys = modifierKeys {
            return !keys.isEmpty && Set(keys).count == keys.count && keys.allSatisfy { ModifierChord.names[$0] != nil } ? nil : "请选择有效的修饰键。"
        }
        if keyCode == 63 { return nil }
        if modifiers & (256 | 4096 | Self.functionModifier) == 0 { return "请搭配 FN、Control 或 Command，避免影响正常打字。" }
        if [36, 48, 51, 53, 63, 117].contains(keyCode) { return "请选一个字母、数字、空格或功能键。" }
        if modifiers == 256 && [0, 4, 6, 7, 8, 9, 12, 13, 46, 49].contains(keyCode) { return "这是常用系统或编辑快捷键，请换一组组合。" }
        return nil
    }
}

public enum ApplicationCategory {
    // Prefer full app identifiers. A store category such as developer-tools
    // covers AI apps, editors, terminals and many tools outside these groups.
    private static let byBundleID: [String: String] = {
        let groups = [
            "ai_tools": ["com.openai.chat", "com.openai.codex", "com.anthropic.claudefordesktop", "com.claude-code-haha.desktop",
                         "com.google.antigravity", "ai.opencode.desktop", "com.kangfenmao.cherrystudio", "ai.elementlabs.lmstudio"],
            "code_editor": ["com.apple.dt.xcode", "com.microsoft.vscode", "com.microsoft.vscodeinsiders", "com.vscodium",
                            "com.todesktop.230313mzl4w4u92", "dev.zed.zed", "dev.zed.zed-preview", "com.sublimetext.4",
                            "com.jetbrains.intellij", "com.jetbrains.intellij.ce", "com.jetbrains.pycharm", "com.jetbrains.pycharm.ce",
                            "com.jetbrains.webstorm", "com.jetbrains.goland", "com.jetbrains.rider", "com.jetbrains.clion",
                            "com.jetbrains.phpstorm", "com.jetbrains.rubymine", "com.google.android.studio"],
            "messaging": ["com.tencent.xinwechat", "com.tencent.weworkmac", "com.tencent.qq", "com.apple.mobilesms", "com.tinyspeck.slackmacgap",
                          "com.electron.lark", "com.electron.feishu", "com.alibaba.dingtalkmac", "com.dingtalk.mac",
                          "5zsl2cju2t.com.dingtalk.mac", "ru.keepcoder.telegram", "com.tdesktop.telegram", "jp.naver.line.mac", "com.hnc.discord",
                          "com.microsoft.teams", "com.microsoft.teams2", "net.whatsapp.whatsapp", "org.whispersystems.signal-desktop"],
            "email": ["com.apple.mail", "com.microsoft.outlook", "org.mozilla.thunderbird", "com.readdle.smartemail-macos",
                      "com.readdle.sparkdesktop", "com.mimestream.mimestream", "com.tencent.foxmail"],
            "document": ["com.apple.iwork.pages", "com.apple.textedit", "com.apple.notes", "com.microsoft.word", "com.microsoft.onenote.mac",
                         "notion.id", "md.obsidian", "com.kingsoft.wpsoffice.mac", "abnerworks.typora", "com.electron.logseq"],
        ]
        return Dictionary(uniqueKeysWithValues: groups.flatMap { group, ids in ids.map { ($0, group) } })
    }()

    private static let terminals: Set<String> = [
        "com.apple.terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "dev.warp.warp-stable", "com.github.wez.wezterm",
    ]

    public static func isTerminal(bundleID: String) -> Bool { terminals.contains(bundleID.lowercased()) }

    public static func detect(bundleID: String, terminalTitle: String? = nil) -> String {
        if let category = byBundleID[bundleID.lowercased()] { return category }
        if isTerminal(bundleID: bundleID), let terminalTitle,
           terminalTitle.range(of: #"(?:^|[—–|]\s*)\s*[✳✻*]?\s*(?:Claude Code|Codex CLI|OpenCode|Gemini CLI)\s*(?=$|[—–|:])"#,
                               options: [.regularExpression, .caseInsensitive]) != nil {
            return "ai_tools"
        }
        return "general"
    }
}
