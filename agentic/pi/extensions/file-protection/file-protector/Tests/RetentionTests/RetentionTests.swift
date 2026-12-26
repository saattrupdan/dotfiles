import XCTest
@testable import file_protector

final class RetentionTests: XCTestCase {
    func testReplacementSurvivesInterruptedPruning() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        var live: Set<String> = ["external"]
        var refuseCreation = false
        var refuseDeletion = false
        var sequence = 0
        let schedule = SnapshotSchedule(directory: folder, list: { live }, create: {
            if refuseCreation { throw CocoaError(.fileWriteUnknown) }
            sequence += 1
            let name = String(sequence)
            live.insert(name)
            return name
        }, remove: { name in
            if refuseDeletion { throw CocoaError(.fileWriteNoPermission) }
            live.remove(name)
        }, free: { 50 << 30 })
        let start = Date()
        try schedule.refresh(at: start)
        try schedule.refresh(at: start.addingTimeInterval(167 * 3600))
        XCTAssertEqual(live, ["external", "1", "2"])
        let week = start.addingTimeInterval(168 * 3600)
        refuseCreation = true
        XCTAssertThrowsError(try schedule.refresh(at: week))
        XCTAssertEqual(live, ["external", "1", "2"])
        refuseCreation = false
        refuseDeletion = true
        XCTAssertThrowsError(try schedule.refresh(at: week))
        refuseDeletion = false
        try schedule.refresh(at: week)
        XCTAssertEqual(live, ["external", "2", "3"])
    }

    func testSharedScheduleAndSpacePressure() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        var live: Set<String> = ["manual"]
        var created = 0
        var available: UInt64 = 100 << 30
        func run(_ hour: Double) throws {
            let schedule = SnapshotSchedule(directory: folder, list: { live }, create: {
                created += 1
                let name = "point-\(created)"
                live.insert(name)
                return name
            }, remove: { name in
                live.remove(name)
                available += 2 << 30
            }, free: { available })
            try schedule.refresh(at: Date(timeIntervalSince1970: hour * 3600))
        }
        try run(0)
        try run(0.99)
        XCTAssertEqual(created, 1)
        try run(1)
        try run(2)
        XCTAssertEqual(live, ["manual", "point-1", "point-3"])
        try run(24)
        try run(25)
        XCTAssertEqual(live, ["manual", "point-1", "point-4", "point-5"])
        available = 49 << 30
        try run(26)
        XCTAssertEqual(live, ["manual", "point-4", "point-5"])
        try run(26)
        XCTAssertEqual(live, ["manual", "point-4", "point-6"])
        try run(194)
        XCTAssertEqual(live, ["manual", "point-7"])
        live.remove("point-7")
        try run(194.1)
        XCTAssertEqual(live, ["manual", "point-8"])
        available = 1 << 30
        try run(195)
        XCTAssertEqual(live, ["manual"])
        XCTAssertEqual(created, 8)
    }
}
