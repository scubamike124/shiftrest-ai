// iPhone audio session type for replies (src/lib/voice/audio-session.ts). A fake
// `navigator.audioSession` stands in for WebKit's; what it changes on a phone (replies audible
// with the ring/silent switch on, recording unchanged) is checked by the device test.
//   bun test tests/audio-session.test.ts
import { beforeEach, describe, expect, test } from "bun:test";
import {
  leavePlaybackSession,
  microphoneReleased,
  microphoneWanted,
  preferPlaybackSession,
  resetAudioSessionForTests,
} from "../src/lib/voice/audio-session";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
function fakeHost() {
  const log: string[] = [];
  let type = "auto";
  const audioSession = {
    get type() {
      return type;
    },
    set type(v: string) {
      type = v;
      log.push(v);
    },
  };
  return { audioSession, log };
}

beforeEach(() => resetAudioSessionForTests());

describe("audio session type", () => {
  test("replies ask for the playback session (not muted by the silent switch)", async () => {
    const h = fakeHost();
    preferPlaybackSession(h);
    await tick();
    expect(h.audioSession.type).toBe("playback");
  });

  test("the microphone always gets WebKit's own choice, set before it is asked for", async () => {
    const h = fakeHost();
    preferPlaybackSession(h);
    await tick();
    microphoneWanted(h); // synchronous, before getUserMedia
    expect(h.audioSession.type).toBe("auto");
    // Replies during the conversation (stream held between turns) do not change it.
    preferPlaybackSession(h);
    await tick();
    expect(h.audioSession.type).toBe("auto");
    microphoneReleased(h);
    expect(h.audioSession.type).toBe("playback");
  });

  test("a tap that unlocks audio AND opens the microphone never switches to playback and back", async () => {
    const h = fakeHost();
    preferPlaybackSession(h); // prepareVoicePlayback() in the tap
    microphoneWanted(h); // the recorder, later in the same tap handler
    await tick();
    expect(h.log).toEqual([]); // stayed "auto" throughout
  });

  test("without spoken replies on the page the type is never touched", async () => {
    const h = fakeHost();
    microphoneWanted(h);
    microphoneReleased(h);
    await tick();
    expect(h.log).toEqual([]);
  });

  test("two recorders: playback returns only when both have let go", async () => {
    const h = fakeHost();
    preferPlaybackSession(h);
    await tick();
    microphoneWanted(h);
    microphoneWanted(h);
    microphoneReleased(h);
    expect(h.audioSession.type).toBe("auto");
    microphoneReleased(h);
    expect(h.audioSession.type).toBe("playback");
    microphoneReleased(h); // an extra release cannot go negative
    microphoneWanted(h);
    expect(h.audioSession.type).toBe("auto");
  });

  test("browsers without the API, or that refuse the type, are left alone", async () => {
    expect(() => {
      preferPlaybackSession({});
      microphoneWanted({});
      microphoneReleased({});
      preferPlaybackSession(null);
    }).not.toThrow();
    const refusing = {
      audioSession: {
        get type() {
          return "auto";
        },
        set type(_v: string) {
          throw new TypeError("not supported");
        },
      },
    };
    preferPlaybackSession(refusing);
    await tick();
    expect(refusing.audioSession.type).toBe("auto");
  });

  test("leaving the live voice page gives the choice back to WebKit, which the other recorders rely on", async () => {
    resetAudioSessionForTests();
    const phone = { audioSession: { type: "auto" } };
    preferPlaybackSession(phone);
    await Promise.resolve();
    expect(phone.audioSession.type).toBe("playback");
    leavePlaybackSession(phone);
    expect(phone.audioSession.type).toBe("auto");
    microphoneReleased(phone);
    expect(phone.audioSession.type).toBe("auto");
  });
});
