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
	func `providers retain all 100 offered promises across drags without evicting earlier files`() async throws {
		let page = AskedPage()
		let drag = drag(over: page)
		// 100-file offer (matching HostBridgeWire's cap) with only the providers retained: every delegate stays alive.
		let hundredFiles = (1...100).map { DraggedFile(file: "f.\($0)", name: "file-\($0).txt") }
		var providers: [NSFilePromiseProvider]?
		autoreleasepool {
			providers = drag.makeProviders(for: hundredFiles)
		}
		let firstBatch = try #require(providers)
		#expect(firstBatch.count == 100)
		#expect(firstBatch.allSatisfy { $0.delegate != nil }, "every provider in a 100-file drag retains its delegate")
		// A later drag must not evict or overwrite any delegate from the earlier drag.
		let secondBatch = drag.makeProviders(for: [DraggedFile(file: "later.1", name: "later.txt")])
		#expect(secondBatch.first?.delegate != nil)
		#expect(firstBatch.allSatisfy { $0.delegate != nil })
	}

	@Test func `dropped providers release unstarted promises immediately and release writing promises on completion`()
		async throws
	{
		let page = AskedPage()
		let drag = drag(over: page)
		let folder = FileManager.default.temporaryDirectory.appending(path: "file-drag-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
		defer { try? FileManager.default.removeItem(at: folder) }
		weak var writingPromise: FilePromise?
		weak var unstartedPromise: FilePromise?
		let writeFinished = Latch<Void>()
		autoreleasepool {
			let providers = drag.makeProviders(for: [
				DraggedFile(file: "1.1", name: "writing.txt"), DraggedFile(file: "1.2", name: "unstarted.txt"),
			])
			writingPromise = providers[0].delegate as? FilePromise
			unstartedPromise = providers[1].delegate as? FilePromise
			providers[0].delegate?.filePromiseProvider(
				providers[0], writePromiseTo: folder.appending(path: "writing.txt")
			) { _ in
				writeFinished.set(())
			}
		}
		#expect(unstartedPromise == nil, "dropping a cancelled drag's provider releases its unstarted promise")
		#expect(writingPromise != nil, "in-flight write retains its promise even after its provider is dropped")
		try await until("active write asked for address") { page.asks == [1] }
		drag.answered(ask: 1, url: nil)
		#expect(await writeFinished.value(within: .seconds(5)) != nil)
		try await until("active write released its promise") { writingPromise == nil }
	}
}

/// A page that runs the app's scripts at once and records the asks for an address by number.
private final class AskedPage: BridgeOutbox.Page {
	var asks: [Int] = []

	func runScript(_ message: HostMessage, origin: Origin) async throws {
		if case .download(let ask, _) = message { asks.append(ask) }
	}
}
