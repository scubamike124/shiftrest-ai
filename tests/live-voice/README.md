# Live voice, in a browser, without a real service

`provider.mjs` stands in for both voice services with real WebRTC media: a hidden Chromium page
answers the call, listens for the end of speech and plays a tone as the answer. `check.e2e.mjs` runs
the whole voice check page (`/lab/pilot-realtime`) against it.

It needs the site on a dev server with `OPENAI_BASE_URL=http://127.0.0.1:5400/v1`,
`LOVABLE_AI_GATEWAY_URL=http://127.0.0.1:5400`, any value for `OPENAI_API_KEY` and `LOVABLE_API_KEY`,
and a stand-in for the database and sign-in.

    PLAYWRIGHT_MODULE=<path to playwright/index.mjs> \
      node tests/live-voice/check.e2e.mjs <site> <database stand-in> pass|refused|left|customer

`companion.e2e.mjs` does the same for the testers' live voice on the Companion page: conversations of two
questions by tap and hands-free, both voices, an interrupted answer, locking the phone, a crisis message, a
refused microphone, a voice service that is down, and a customer who must not notice any of it.

    node tests/live-voice/companion.e2e.mjs <site> <database stand-in> <consent.json> 10

With `LONG=1` it also plays three answers of 30 s in a row, each with a pause of 2.5 s in the middle, with
both voices, by tap and hands-free.

With `START=1` it measures the start instead (`start.mjs`): from the tap to the talk with all its steps, and
apart from it the time to the answer, for 20 talks one after the other, with a slow database and a slow voice
service, after failures, after leaving the page, and without a network. `START=old` measures a version without
the fast start. The stand-in for the database has to know `/__delay?ms=` for this.

It proves the page, the client, the money limit and the measuring. It does not prove the real
services, an iPhone, its microphone, loudspeaker or network.

The questions in `public/lab/*.mp3` are synthetic speech, made with Piper and its voice
`en_US-ljspeech-medium` (LJ Speech dataset, public domain).
