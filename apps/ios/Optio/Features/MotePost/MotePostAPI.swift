import Foundation

// The web and native clients use the same read-only directory. All private
// credentials, including the account reader's key, remain on the API host.
struct MotePostChannel: Decodable, Hashable, Identifiable, Sendable {
    let id: String
    let group: String
    let board: String
    let channel: String
    let canPost: Bool
    let personalPost: Bool?
    let enrolled: Bool?
}

struct MotePostSession: Decodable, Hashable, Identifiable, Sendable {
    let id: String
    let title: String
    let address: String
    let channels: [MotePostChannel]?
}

struct MotePostRoster: Decodable, Hashable, Sendable {
    let group: String
    let owner: String
    let members: [String]
}

struct MotePostReader: Decodable, Hashable, Sendable {
    let address: String
    let groups: [String]
}

struct MotePostAgent: Decodable, Hashable, Identifiable, Sendable {
    let id: String
    let handle: String
    let name: String
    let address: String
    let channelIds: [String]
    let here: Bool?

    var mention: String { "@" + handle }
}

struct MotePostTeam: Decodable, Hashable, Sendable {
    let handle: String
    let name: String
    let agentIds: [String]
}

struct MotePostDirectory: Decodable, Hashable, Sendable {
    let channels: [MotePostChannel]
    let reader: MotePostReader?
    let sessions: [MotePostSession]
    let rosters: [MotePostRoster]
    let agents: [MotePostAgent]?
    let teams: [MotePostTeam]?

    func agents(in channel: MotePostChannel) -> [MotePostAgent] {
        (agents ?? []).filter { $0.channelIds.contains(channel.id) }
            .sorted { $0.handle < $1.handle }
    }
}

typealias MotePostJSON = AnyCodable

extension AnyCodable {
    var pretty: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(self) else { return description }
        return String(decoding: data, as: UTF8.self)
    }
}

struct MotePostPost: Decodable, Identifiable, Hashable, Sendable {
    struct Body: Decodable, Hashable, Sendable {
        let text: String?
        let replyTo: String?
        let data: MotePostJSON?
        let parts: [MotePostJSON]?

        enum CodingKeys: String, CodingKey {
            case text, data, parts
            case replyTo = "reply_to"
        }
    }

    let id: String
    let from: String
    let created: TimeInterval
    let body: Body
}

struct MotePostFeed: Decodable, Hashable, Sendable {
    let posts: [MotePostPost]
    let replies: [String: Int]?
    let next: String?

    // Keep the wire order for cursors and Topics (ranked by activity). Chat
    // pages and replies arrive newest first, including the thread opener.
    func timeline(topics: Bool, excluding opener: String?) -> [MotePostPost] {
        if topics { return posts }
        return posts.reversed().filter { $0.id != opener }
    }

    // A refresh overlaps the existing timeline. Keep its newer page first,
    // preserving the older cursor and each signed message exactly once.
    func appendingHistory(_ history: Self) -> Self {
        var seen = Set(posts.map(\.id))
        return Self(posts: posts + history.posts.filter { seen.insert($0.id).inserted },
                    replies: (history.replies ?? [:]).merging(replies ?? [:]) { _, latest in latest },
                    next: history.next)
    }
}

extension APIClient {
    func motePostDirectory() async throws -> MotePostDirectory {
        try await get("/api/work/motepost/directory")
    }

    func motePostChannels() async throws -> [MotePostChannel] {
        struct Catalog: Decodable { let channels: [MotePostChannel] }
        return try await get("/api/work/motepost", as: Catalog.self).channels
    }

    func motePostFeed(channelId: String, group: String, sessionId: String?, view: String,
                      search: String? = nil, thread: String? = nil, before: String? = nil) async throws -> MotePostFeed {
        // An explicit null selects the personal reader. Omitted sessionId is invalid.
        var body: [String: AnyCodable] = [
            "channelId": .string(channelId), "group": .string(group),
            "sessionId": sessionId.map(AnyCodable.string) ?? .null,
            "view": .string(view), "limit": .int(20),
        ]
        if let search, !search.isEmpty { body["search"] = .string(search) }
        if let thread { body["thread"] = .string(thread) }
        if let before { body["before"] = .string(before) }
        return try await post("/api/work/motepost/feed", body: body)
    }

    func publishMotePost(channel: MotePostChannel, address: String, text: String, replyTo: String?) async throws {
        struct Receipt: Decodable { let id: String }
        var body = ["channelId": channel.id, "group": channel.group, "address": address, "text": text]
        if let replyTo { body["replyTo"] = replyTo }
        _ = try await post("/api/work/motepost/publish", body: body, as: Receipt.self)
    }

    @discardableResult
    func configureMotePostReader(roster: String?) async throws -> String {
        struct Reader: Decodable { let address: String }
        let body = roster.map { ["action": "join", "roster": $0] } ?? ["action": "create"]
        return try await post("/api/work/motepost/reader", body: body, as: Reader.self).address
    }

    func joinMotePostSession(id: String, roster: String) async throws {
        try await post("/api/work/\(id)/motepost", body: ["roster": roster])
    }
}
