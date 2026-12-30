// The files a drag carries out of the page (FileDrag.swift), without a drag: a file's address is asked of the page
// (`download`, numbered), and its answer counts only as an address on the Pi's origin; a document that goes away
// answers its asks with none. A drag itself, through WebKit and Finder, is the person's to try.

import AppKit
import Foundation
import Testing
import WebKit

@testable import PiKit

@Suite(.timeLimit(.minutes(1))) @MainActor struct FileDragTests {
	let origin = Origin(scheme: "http", host: "127.0.0.1", port: 8789)!

	/// The window's drag of files over `page`, on the Pi's origin.
	private func drag(over page: AskedPage, clock: any Clock<Duration> = ContinuousClock()) -> FileDrag {
		let outbox = BridgeOutbox()
		outbox.page = page
		outbox.origin = origin
		return FileDrag(outbox: outbox, origin: { [origin] in origin }, isPage: { _ in true }, clock: clock)
	}

	@Test func `a file's address is asked of the page, and its answer on the Pi's origin is the address`() async throws
	{
		let page = AskedPage()
		let drag = drag(over: page)
		async let address = drag.address(of: "1.1")
		try await until("the ask runs") { page.asks == [1] }
		drag.answered(ask: 1, url: "http://127.0.0.1:8789/x/pi.files/download/w/m/a.txt?s=1")
		#expect(await address == URL(string: "http://127.0.0.1:8789/x/pi.files/download/w/m/a.txt?s=1"))
	}

	@Test(arguments: [
		"https://elsewhere.example/a.txt", "http://127.0.0.1:8790/a.txt", "file:///etc/passwd", "not an address",
	])
	func `an answer off the Pi's origin is no address`(url: String) async throws {
		let page = AskedPage()
		let drag = drag(over: page)
		async let address = drag.address(of: "1.1")
		try await until("the ask runs") { page.asks == [1] }
		drag.answered(ask: 1, url: url)
		#expect(await address == nil)
	}

	@Test func `the page's none, and a document gone away, are no address`() async throws {
		let page = AskedPage()
		let drag = drag(over: page)
		async let first = drag.address(of: "1.1")
		try await until("the first ask runs") { page.asks == [1] }
		drag.answered(ask: 1, url: nil)
		#expect(await first == nil)
		async let second = drag.address(of: "1.2")
		try await until("the second ask runs") { page.asks == [1, 2] }
		drag.reset()
		#expect(await second == nil)
		// An answer after it counts for nothing.
		drag.answered(ask: 2, url: "http://127.0.0.1:8789/a.txt")
	}

	@Test func `ask timeout tasks are cancelled on reply and reset and expire when unanswered`() async throws {
		let page = AskedPage()
		let clock = ManualClock()
		let drag = drag(over: page, clock: clock)
		// Reply cancels timeout task.
		let first = Task { await drag.address(of: "1.1") }
		try await until("first timeout scheduled") { page.asks == [1] && clock.sleeping == 1 }
		drag.answered(ask: 1, url: "http://127.0.0.1:8789/a.txt")
		#expect(await first.value == URL(string: "http://127.0.0.1:8789/a.txt"))
		try await until("first timeout cancelled") { clock.sleeping == 0 }
		// Reset cancels timeout task.
		let second = Task { await drag.address(of: "1.2") }
		try await until("second timeout scheduled") { page.asks == [1, 2] && clock.sleeping == 1 }
		drag.reset()
		#expect(await second.value == nil)
		try await until("second timeout cancelled") { clock.sleeping == 0 }
		// Unanswered ask resolves to nil once timeout fires.
		let third = Task { await drag.address(of: "1.3") }
		try await until("third timeout scheduled") { page.asks == [1, 2, 3] && clock.sleeping == 1 }
		clock.advance(by: FileDrag.askLasts)
		#expect(await third.value == nil)
		#expect(clock.sleeping == 0)
	}

	@Test
	func `active file promises stay retained across later drags until completion and cancelled drags stay bounded`()
		async throws
	{
		let page = AskedPage()
		let drag = drag(over: page)
		let folder = FileManager.default.temporaryDirectory.appending(path: "file-drag-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
		defer { try? FileManager.default.removeItem(at: folder) }
		weak var activePromise: FilePromise?
		var writeFinished = false
		do {
			let first = try #require(drag.makePromises(for: [DraggedFile(file: "1.1", name: "first.txt")]).first)
			activePromise = first
			// A second drag starting before the first even begins writing must not drop the first promise.
			_ = drag.makePromises(for: [DraggedFile(file: "1.2", name: "second.txt")])
			#expect(activePromise != nil)
			let provider = first.provider(carrying: [])
			first.filePromiseProvider(provider, writePromiseTo: folder.appending(path: "first.txt")) { _ in
				Task { @MainActor in writeFinished = true }
			}
		}
		try await until("active write asked for address") { page.asks == [1] }
		// Flood with more cancelled drags than the pending cap: oldest unstarted promises get pruned, active stays.
		weak var oldestCancelled: FilePromise?
		do {
			let cancelled = try #require(drag.makePromises(for: [DraggedFile(file: "c.0", name: "c0.txt")]).first)
			oldestCancelled = cancelled
		}
		for i in 1...(FileDrag.maxPendingPromises + 2) {
			_ = drag.makePromises(for: [DraggedFile(file: "c.\(i)", name: "c\(i).txt")])
		}
		#expect(oldestCancelled == nil, "unstarted promises from cancelled drags are bounded")
		#expect(activePromise != nil, "in-flight promise remains retained across subsequent drags")
		// Answering nil ends the active write and releases the promise.
		drag.answered(ask: 1, url: nil)
		try await until("active write finished and released") { writeFinished && activePromise == nil }
	}
}

/// A page that runs the app's scripts at once and records the asks for an address by number.
private final class AskedPage: BridgeOutbox.Page {
	var asks: [Int] = []

	func runScript(_ message: HostMessage, origin: Origin) async throws {
		if case .download(let ask, _) = message { asks.append(ask) }
	}
}
