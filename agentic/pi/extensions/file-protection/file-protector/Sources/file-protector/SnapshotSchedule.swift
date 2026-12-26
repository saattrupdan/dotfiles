import Foundation

struct SnapshotSchedule {
    let directory: URL
    let list: () throws -> Set<String>
    let create: () throws -> String
    let remove: (String) throws -> Void
    let free: () throws -> UInt64

    private struct Point: Codable {
        let name: String
        let created: Date
        var hours: Set<Int>
    }

    func refresh(at now: Date) throws {
        let files = FileManager.default
        try files.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let lock = open(directory.appendingPathComponent("schedule.lock").path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard lock >= 0 else { throw CocoaError(.fileWriteUnknown) }
        defer { close(lock) }
        guard flock(lock, LOCK_EX) == 0 else { throw CocoaError(.fileLocking) }

        let state = directory.appendingPathComponent("schedule.json")
        let live = try list()
        var points: [Point] = []
        if files.fileExists(atPath: state.path) {
            points = try JSONDecoder().decode([Point].self, from: Data(contentsOf: state))
                .filter { live.contains($0.name) }
        }
        func save() throws {
            try JSONEncoder().encode(points).write(to: state, options: .atomic)
        }
        func pruneRetired() throws {
            for point in points where point.hours.isEmpty {
                try remove(point.name)
                points.removeAll { $0.name == point.name }
                try save()
            }
        }
        let floor: UInt64 = 50 << 30
        if try free() < floor {
            while let oldest = points.min(by: { $0.created < $1.created }) {
                try remove(oldest.name)
                points.removeAll { $0.name == oldest.name }
                try save()
                if try free() >= floor { break }
            }
            return
        }
        try pruneRetired()
        let due = Set([1, 24, 168].filter { hours in
            !points.contains { $0.hours.contains(hours) && now.timeIntervalSince($0.created) < Double(hours * 3600) }
        })
        guard !due.isEmpty else { return }
        let name = try create()
        guard !live.contains(name) else { throw CocoaError(.fileWriteFileExists) }
        for i in points.indices { points[i].hours.subtract(due) }
        points.append(Point(name: name, created: now, hours: due))
        try save()
        try pruneRetired()
    }
}
