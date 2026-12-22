import SwiftUI

/// Highlight the prompt syntax in shared/src/prompt-keywords without implying
/// that a particular harness ran a command or has a skill installed. Keep the
/// original characters in one Text for selection, VoiceOver and line wrapping.
enum ChatKeywords {
    static let skillColor = AppTheme.adaptive(light: 0x006459, dark: 0x72DCCD)
    private static let environment: Set<String> = [
        "PATH", "HOME", "USER", "SHELL", "PWD", "TMPDIR", "TEMP", "TMP", "LANG", "TERM", "XDG_CONFIG_HOME",
    ]

    // Skip templates and backtick examples in literal user bubbles. Slash
    // commands begin a line. A Codex skill can appear anywhere in a sentence.
    private static let tokens = try! NSRegularExpression(pattern: #"""
        (?mx)
        \{\{[^{}]*\}\} | ```[\s\S]*?(?:```|\z) | `[^`\n]*`
        | ^[\t\x20]*(/[a-zA-Z][a-zA-Z0-9_:.-]*)(?=\s|$)
        | (?<![\w$\\])(\$[A-Za-z][a-zA-Z0-9_:-]*+)(?!\{)
        | \A\s*(?-x:Use the (create_goal) tool to set and pursue the following objective\.)
        """#)

    static func literal(_ source: String) -> AttributedString {
        highlighted(AttributedString(source))
    }

    static func highlighted(_ parsed: AttributedString) -> AttributedString {
        let text = String(parsed.characters)
        guard text.contains("$") || text.contains("/") || text.contains("create_goal") else { return parsed }
        var result = parsed
        for match in tokens.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            // The template and code alternatives have no capture group.
            let token = (1..<match.numberOfRanges).lazy.map { match.range(at: $0) }.first { $0.location != NSNotFound }
            guard let token, let range = Range<AttributedString.Index>(token, in: result),
                  result[range].runs.count == 1,
                  result[range].link == nil, result[range].inlinePresentationIntent?.contains(.code) != true else { continue }
            let name = String(result[range].characters)
            if name.first == "$" {
                let skill = name.dropFirst()
                guard !environment.contains(skill.uppercased()), skill.contains(where: \.isLowercase) else { continue }
            }
            let goal = name == "/goal" || name == "create_goal"
            let tint = goal ? AppTheme.accent : skillColor
            result[range].foregroundColor = tint
            result[range].backgroundColor = tint.opacity(0.09)
            result[range].inlinePresentationIntent = (result[range].inlinePresentationIntent ?? []).union(.stronglyEmphasized)
        }
        return result
    }
}
