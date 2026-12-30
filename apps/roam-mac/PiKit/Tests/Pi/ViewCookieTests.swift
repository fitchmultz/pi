// Radius view cookie exchange (ViewCookie.swift), against a loopback HTTP server: 3xx redirects are refused directly
// without following to the redirect target, and stripping `path` as the sole query item leaves no trailing `?`.

import Foundation
import Synchronization
import Testing

@testable import PiKit

@Suite(.timeLimit(.minutes(1))) struct ViewCookieTests {
	/// A loopback server recording request targets and serving a custom response per target.
	private final class Server: Sendable {
		let port: Int
		private let serving = Mutex(true)
		private let recorded = Mutex<[String]>([])

		var targets: [String] { recorded.withLock { $0 } }

		init(_ respond: @escaping @Sendable (_ target: String) -> Data) throws {
			let fd: Int32
			(fd, port) = try Loopback.listening()
			Loopback.accept(
				on: fd, while: { [self] in serving.withLock { $0 } },
				serve: { [self] head, client in
					let target = String(head.split(separator: " ").dropFirst().first ?? "")
					recorded.withLock { $0.append(target) }
					Loopback.write(respond(target), to: client)
				})
		}

		func url(_ path: String) throws -> URL { try #require(URL(string: "http://127.0.0.1:\(port)\(path)")) }

		func close() { serving.withLock { $0 = false } }
	}

	@Test func aRedirectIsRefusedWithoutFollowingToTheTarget() async throws {
		let server = try Server { target in
			if target.hasPrefix("/__grant") {
				return Data(
					("HTTP/1.1 302 Found\r\nLocation: /after\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").utf8)
			}
			return Data(
				("HTTP/1.1 204 No Content\r\nSet-Cookie: rdtun_view=stolen; Path=/; HttpOnly; SameSite=Lax\r\n"
					+ "Connection: close\r\n\r\n").utf8)
		}
		defer { server.close() }
		let grant = try server.url("/__grant?token=g&path=/")
		await #expect(throws: ViewCookie.Failure.refused(302)) {
			try await ViewCookie.exchange(grant)
		}
		#expect(server.targets == ["/__grant?token=g"], "redirect target must never be requested")
	}

	@Test func strippingTheOnlyPathQueryItemLeavesNoTrailingQuestionMark() async throws {
		let server = try Server { _ in
			Data(
				("HTTP/1.1 204 No Content\r\nSet-Cookie: rdtun_view=clean; Path=/; HttpOnly; SameSite=Lax\r\n"
					+ "Connection: close\r\n\r\n").utf8)
		}
		defer { server.close() }
		let cookie = try await ViewCookie.exchange(try server.url("/__grant?path=/w/pi"))
		#expect(cookie.name == "rdtun_view" && cookie.value == "clean")
		#expect(server.targets == ["/__grant"], "no empty query string left behind")
	}
}
