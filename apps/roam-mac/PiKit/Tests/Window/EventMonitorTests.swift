// Local event monitors (EventMonitor.swift): dropping a monitor without calling `stop()` still removes its AppKit
// monitor and releases its handler closure.

import AppKit
import Testing

@testable import PiKit

extension OnScreen {
	@Suite @MainActor struct EventMonitorTests {
		private final class Held {}

		@Test func monitorDroppedWithoutStopRemovesItselfAndReleasesItsHandler() {
			weak var held: Held?
			autoreleasepool {
				let holding = Held()
				held = holding
				let monitor = EventMonitor(.leftMouseDown) { event in
					_ = holding
					return event
				}
				_ = monitor
			}
			#expect(held == nil, "the monitor registration and handler went with EventMonitor")
		}
	}
}
