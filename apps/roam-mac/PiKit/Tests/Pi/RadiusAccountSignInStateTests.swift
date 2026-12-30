// The menu bar item's Radius account table (RadiusAccountSignInState.swift): the status is read when asked, one read at
// a time; the account is what the last answer of a read or a sign-out said (unknown before any, unavailable with no
// answer); a confirmed sign-out signs out.

import Foundation
import Testing

@testable import PiKit

@Suite struct RadiusAccountSignInStateTests {
	private static let signedIn = RadiusAccountAnswer.state(.signedIn(organization: "Earendil"))
	private static let signedOut = RadiusAccountAnswer.state(.signedOut)

	/// A table that took `events`, with the effects of the last.
	private static func taking(_ events: [RadiusAccountSignInMachine.Event]) -> (
		RadiusAccountSignInMachine, [RadiusAccountSignInMachine.Effect]
	) {
		var machine = RadiusAccountSignInMachine()
		var effects: [RadiusAccountSignInMachine.Effect] = []
		for event in events { effects = machine.take(event) }
		return (machine, effects)
	}

	@Test func theStatusIsReadWhenAskedOneReadAtATime() {
		var (machine, effects) = Self.taking([.statusAsked])
		#expect(effects == [.read(generation: 0)])
		#expect(machine.reading)
		#expect(machine.take(.statusAsked) == [], "one read at a time")
		#expect(machine.take(.read(generation: 0, Self.signedOut)) == [])
		#expect(!machine.reading)
		#expect(machine.take(.statusAsked) == [.read(generation: 0)])
	}

	@Test func theAccountIsWhatTheLastAnswerSaid() {
		let cases: [(RadiusAccountAnswer, RadiusAccountSignInMachine.Account)] = [
			(Self.signedIn, .signedIn(organization: "Earendil")), (Self.signedOut, .signedOut), (.failed, .unavailable),
		]
		#expect(RadiusAccountSignInMachine().account == .unknown)
		for (answer, account) in cases {
			#expect(Self.taking([.statusAsked, .read(generation: 0, answer)]).0.account == account, "\(answer)")
			#expect(Self.taking([.signOutConfirmed, .logoutAnswered(answer)]).0.account == account, "\(answer)")
		}
	}

	@Test func aConfirmedSignOutSignsOut() {
		var (machine, effects) = Self.taking([.statusAsked, .read(generation: 0, Self.signedIn), .signOutConfirmed])
		#expect(effects == [.logout])
		effects = machine.take(.logoutAnswered(Self.signedOut))
		#expect(machine.account == .signedOut)
		#expect(effects == [])
	}

	@Test func staleReadsCannotOverwriteSignedOutOrClearNewerRead() {
		// Read started before sign-out arrives after logout completed: ignored, account stays signedOut.
		var (machine, effects) = Self.taking([.statusAsked, .read(generation: 0, Self.signedIn)])
		#expect(machine.take(.statusAsked) == [.read(generation: 0)])
		#expect(machine.reading)
		#expect(machine.take(.signOutConfirmed) == [.logout])
		#expect(!machine.reading, "signOutConfirmed invalidates in-flight read cleanly")
		// A read started while logout is in flight gets generation 1 and is also invalidated when logout answers.
		#expect(machine.take(.statusAsked) == [.read(generation: 1)])
		#expect(machine.reading)
		#expect(machine.take(.logoutAnswered(Self.signedOut)) == [])
		#expect(machine.account == .signedOut)
		#expect(!machine.reading)
		// Stale answers from generation 0 and generation 1 must not overwrite signedOut.
		#expect(machine.take(.read(generation: 0, Self.signedIn)) == [])
		#expect(machine.take(.read(generation: 1, Self.signedIn)) == [])
		#expect(machine.account == .signedOut)
		#expect(!machine.reading)
		// A new post-logout read gets generation 2; stale generation 0 arriving mid-flight must not clear it.
		effects = machine.take(.statusAsked)
		#expect(effects == [.read(generation: 2)])
		#expect(machine.reading)
		#expect(machine.take(.read(generation: 0, Self.signedIn)) == [])
		#expect(machine.reading)
		#expect(machine.account == .signedOut)
		#expect(machine.take(.read(generation: 2, Self.signedOut)) == [])
		#expect(!machine.reading)
		#expect(machine.account == .signedOut)
	}
}
