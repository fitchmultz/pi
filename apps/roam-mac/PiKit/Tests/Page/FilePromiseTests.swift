// Dragged file promise downloads (FilePromise.swift), against a loopback HTTP server: downloads use an ephemeral
// session that neither sends nor stores shared cookies, and refuses HTTP redirects.

import AppKit
import Foundation
import Synchronization
import Testing

@testable import PiKit

@Suite(.timeLimit(.minutes(1))) @MainActor struct FilePromiseTests {
	/// A loopback server recording each request's target and headers.
	private final class Server: Sendable {
		let port: Int
		private let serving = Mutex(true)
		private let requests = Mutex<[(target: String, head: String)]>([])

		var seen: [(target: String, head: String)] { requests.withLock { $0 } }

		init(_ respond: @escaping @Sendable (_ target: String) -> Data) throws {
			let fd: Int32
			(fd, port) = try Loopback.listening()
			Loopback.accept(
				on: fd, while: { [self] in serving.withLock { $0 } },
				serve: { [self] head, client in
					let target = String(head.split(separator: " ").dropFirst().first ?? "")
					requests.withLock { $0.append((target, head)) }
					Loopback.write(respond(target), to: client)
				})
		}

		func url(_ path: String) throws -> URL { try #require(URL(string: "http://127.0.0.1:\(port)\(path)")) }

		func close() { serving.withLock { $0 = false } }
	}

	/// Writes `promise` to `destination` and returns any error passed to its completion handler.
	private func write(_ promise: FilePromise, to destination: URL) async -> (any Error)? {
		let provider = promise.provider(carrying: [])
		return await withCheckedContinuation { continuation in
			promise.filePromiseProvider(provider, writePromiseTo: destination) { error in
				continuation.resume(returning: error)
			}
		}
	}

	@Test func aDownloadUsesAnEphemeralSessionWithoutSharedCookies() async throws {
		let server = try Server { _ in
			let body = "dragged bytes"
			return Data(
				("HTTP/1.1 200 OK\r\nSet-Cookie: drag_leak=secret; Path=/\r\n"
					+ "Content-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)").utf8)
		}
		defer { server.close() }
		let source = try server.url("/file.txt")
		let seeded = try #require(
			HTTPCookie(properties: [
				.domain: "127.0.0.1", .path: "/", .name: "shared_auth", .value: "top-secret",
			]))
		HTTPCookieStorage.shared.setCookie(seeded)
		defer {
			HTTPCookieStorage.shared.deleteCookie(seeded)
			for cookie in HTTPCookieStorage.shared.cookies(for: source) ?? [] where cookie.name == "drag_leak" {
				HTTPCookieStorage.shared.deleteCookie(cookie)
			}
		}
		let folder = FileManager.default.temporaryDirectory.appending(path: "file-promise-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
		defer { try? FileManager.default.removeItem(at: folder) }
		let destination = folder.appending(path: "file.txt")
		let promise = FilePromise(file: DraggedFile(file: "1", name: "file.txt")) { source }
		let error = await write(promise, to: destination)
		#expect(error == nil)
		#expect(try String(contentsOf: destination, encoding: .utf8) == "dragged bytes")
		let head = try #require(server.seen.first?.head)
		#expect(!head.lowercased().contains("cookie:"), "shared cookies must not be sent")
		#expect(
			(HTTPCookieStorage.shared.cookies(for: source) ?? []).allSatisfy { $0.name != "drag_leak" },
			"response cookies must not be stored")
	}

	@Test func aRedirectIsRefusedAndRemovesTheEmptyDestinationFile() async throws {
		let server = try Server { target in
			if target == "/start" {
				return Data(
					("HTTP/1.1 302 Found\r\nLocation: /target\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").utf8)
			}
			let body = "redirected payload"
			return Data(
				("HTTP/1.1 200 OK\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)").utf8)
		}
		defer { server.close() }
		let folder = FileManager.default.temporaryDirectory.appending(path: "file-promise-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
		defer { try? FileManager.default.removeItem(at: folder) }
		let destination = folder.appending(path: "file.txt")
		let source = try server.url("/start")
		let promise = FilePromise(file: DraggedFile(file: "1", name: "file.txt")) { source }
		let error = await write(promise, to: destination)
		#expect(error != nil)
		#expect(!FileManager.default.fileExists(atPath: destination.path))
		#expect(server.seen.map(\.target) == ["/start"], "redirect target must never be requested")
	}
}
