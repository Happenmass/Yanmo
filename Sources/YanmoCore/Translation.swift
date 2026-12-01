import Foundation

public enum InputAction: String, Codable, CaseIterable, Identifiable {
    case dictation, voiceTranslation, selectionTranslation
    public var id: String { rawValue }
    public var label: String {
        switch self { case .dictation: return "语音输入"; case .voiceTranslation: return "口述翻译"; case .selectionTranslation: return "划词翻译" }
    }
    public var defaults: [InputShortcut] {
        switch self {
        case .dictation: return InputShortcut.defaults
        case .voiceTranslation: return [InputShortcut(keyCode: 63, modifiers: 512, keyLabel: "FN")]
        case .selectionTranslation: return [InputShortcut(keyCode: 49, modifiers: InputShortcut.functionModifier, keyLabel: "Space")]
        }
    }
}

public struct ShortcutBinding {
    public let action: InputAction
    public let shortcut: InputShortcut
    public init(action: InputAction, shortcut: InputShortcut) { self.action = action; self.shortcut = shortcut }
    public static func conflict(in bindings: [ShortcutBinding]) -> String? {
        var owners: [String: InputAction] = [:]
        for binding in bindings {
            if let owner = owners[binding.shortcut.id] { return "\(binding.shortcut.label) 已用于\(owner.label)，请选择不同的快捷键。" }
            owners[binding.shortcut.id] = binding.action
        }
        return nil
    }
}
