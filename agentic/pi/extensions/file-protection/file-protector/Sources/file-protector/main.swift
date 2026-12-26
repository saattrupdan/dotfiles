import Foundation

@main struct Main {
    static func main() {
        do { try run() } catch {
            FileHandle.standardError.write(Data("\(error)\n".utf8))
            exit(1)
        }
    }

    static func run() throws {
        let a = CommandLine.arguments
        guard a.count > 1 else { exit(0) }
        switch a[1] {
        case "snapshot", "scheduled-snapshot":
            let directory = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".local/state/pi-file-protection")
            let schedule = SnapshotSchedule(directory: directory, list: { Set(try inventory().values) }, create: automaticSnapshot, remove: remove) {
                let size = try FileManager.default.attributesOfFileSystem(forPath: "/System/Volumes/Data")[.systemFreeSize]
                guard let bytes = size as? NSNumber else { throw CocoaError(.fileReadUnknown) }
                return bytes.uint64Value
            }
            try schedule.refresh(at: Date())
            print(#"{"status":"success"}"#)
        case "manual-snapshot":
            let name = try snapshot()
            print("{\"status\":\"success\",\"snapshotName\":\"\(name)\"}")
        case "list-snapshots", "list":
            print("{\"status\":\"success\",\"snapshots\":\(try inventory().keys.sorted())}")
        case "check-command": if a.count > 2 { checkCommand(Array(a.dropFirst(2))) }
        default: exit(1)
        }
    }

    static func execute(_ executable: String, _ arguments: [String]) throws -> Data {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        let pipe = Pipe()
        process.standardOutput = pipe
        try process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw CocoaError(.fileWriteUnknown) }
        return data
    }

    static func snapshot() throws -> String {
        let output = String(decoding: try execute("/usr/bin/tmutil", ["localsnapshot", "/"]), as: UTF8.self)
        guard let date = output.split(whereSeparator: { $0.isWhitespace }).last,
              date.range(of: #"^[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6}$"#, options: .regularExpression) != nil
        else { throw CocoaError(.fileReadCorruptFile) }
        return "com.apple.TimeMachine.\(date).local"
    }

    static func inventory() throws -> [String: String] {
        struct Inventory: Decodable {
            struct Entry: Decodable {
                let SnapshotName: String
                let SnapshotUUID: UUID
            }
            let Snapshots: [Entry]
        }
        let data = try execute("/usr/sbin/diskutil", ["apfs", "listSnapshots", "/System/Volumes/Data", "-plist"])
        let inventory = try PropertyListDecoder().decode(Inventory.self, from: data)
        var result: [String: String] = [:]
        for entry in inventory.Snapshots where entry.SnapshotName.hasPrefix("com.apple.TimeMachine.") {
            result[entry.SnapshotName] = entry.SnapshotUUID.uuidString
        }
        return result
    }

    static func automaticSnapshot() throws -> String {
        let name = try snapshot()
        guard let id = try inventory()[name] else { throw CocoaError(.fileReadNoSuchFile) }
        return id
    }

    static func remove(_ id: String) throws {
        _ = try execute("/usr/sbin/diskutil", ["apfs", "deleteSnapshot", "/System/Volumes/Data", "-uuid", id])
    }

    static func checkCommand(_ args: [String]) {
        let cmd = args.joined(separator: " ")
        var (c, h, m) = (false, false, false)
        // Leading word boundaries are load-bearing. `dd\s+` without one matches the
        // "dd" inside "git add .", so every `git add` looked like a `dd` disk write
        // and was blocked; `rm\s+` likewise matched "harm " and "charm ".
        let patterns: [(String, String)] = [
            (#"\brm\s+-rf\s+/"#, "c"), (#"\brm\s+-rf\s+\*"#, "c"), (#"\brm\s+-rf"#, "h"),
            (#"\brm\s+"#, "m"), (#"\bdd\s+"#, "h"), (#"\bmkfs"#, "c"), (#"\bchmod\s+-R\s+777"#, "h")
        ]
        for (pat, sev) in patterns {
            if let r = try? NSRegularExpression(pattern: pat), !r.matches(in: cmd, range: NSRange(cmd.startIndex..., in: cmd)).isEmpty {
                if sev == "c" { c = true } else if sev == "h" { h = true } else { m = true }
            }
        }
        let block = c || h
        let result: [String: Any] = ["command": cmd, "shouldBlock": block, "critical": c, "high": h, "medium": m]
        if let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]),
           let json = String(data: data, encoding: .utf8) { print(json) }

    }
}
