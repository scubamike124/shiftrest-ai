#!/usr/bin/env python3
"""Synthetic microphone input and reply clips for the browser voice harness (no recordings of people).

Writes into the directory given as argv[1]:
  speech-loop.wav   0.8 s quiet, 2.4 s speech-like sound, 4.8 s quiet           (8 s loop)
  pause-loop.wav    0.8 s quiet, 1.2 s speech, 1.3 s pause, 1.6 s speech, 5.1 s quiet (10 s loop)
  long-loop.wav     0.5 s quiet, 19 s speech with short gaps, 5.5 s quiet        (25 s loop)
  think-loop.wav    6 s quiet, 11 s speech, 5 s quiet                            (22 s loop)
  quiet.wav         10 s of room noise only
  noisy-loop.wav    speech-loop over steady loud room noise (RMS ~0.02)
  short-loop.wav    0.3 s quiet, 2.2 s speech, 2.7 s quiet (5.2 s loop, for many turns in little time)
  late-loop.wav     3 s quiet, 2.2 s speech, 3 s quiet (8.2 s loop: nothing is said right after the mic opens)
Chromium's fake microphone plays the chosen file in a loop.
"""
import sys, wave
import numpy as np

RATE = 48000
rng = np.random.default_rng(7)

def quiet(sec, level=0.0015):
    return rng.normal(0, level, int(sec * RATE))

def speech(sec, level=0.16):
    n = int(sec * RATE)
    t = np.arange(n) / RATE
    f0 = 135 + 18 * np.sin(2 * np.pi * 0.7 * t)          # slow pitch movement
    phase = 2 * np.pi * np.cumsum(f0) / RATE
    sig = sum(np.sin(k * phase) / k for k in range(1, 12))  # voiced harmonics
    sig += 0.25 * rng.normal(0, 1, n)                        # breath / consonant noise
    syll = 0.55 + 0.45 * np.sin(2 * np.pi * 4.2 * t - 1.2)   # ~4 syllables a second
    sig *= np.clip(syll, 0.12, 1)
    edge = int(0.02 * RATE)
    env = np.ones(n); env[:edge] = np.linspace(0, 1, edge); env[-edge:] = np.linspace(1, 0, edge)
    sig *= env
    return sig / np.sqrt(np.mean(sig ** 2)) * level

def write(path, parts):
    x = np.concatenate(parts)
    pcm = (np.clip(x, -1, 1) * 32767).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(pcm.tobytes())
    print(f"{path}: {len(x) / RATE:.1f} s")

out = sys.argv[1]
write(f"{out}/speech-loop.wav", [quiet(0.8), speech(2.4), quiet(4.8)])
write(f"{out}/pause-loop.wav", [quiet(0.8), speech(1.2), quiet(1.3), speech(1.6), quiet(5.1)])
long = []
for _ in range(5):
    long += [speech(3.6), quiet(0.2)]
write(f"{out}/long-loop.wav", [quiet(0.5)] + long + [quiet(5.5)])
write(f"{out}/think-loop.wav", [quiet(6.0), speech(11.0), quiet(5.0)])
write(f"{out}/quiet.wav", [quiet(10.0)])
noisy = np.concatenate([quiet(0.8), speech(2.4), quiet(4.8)]) + rng.normal(0, 0.02, 8 * RATE)
write(f"{out}/noisy-loop.wav", [noisy])
write(f"{out}/short-loop.wav", [quiet(0.3), speech(2.2), quiet(2.7)])
write(f"{out}/late-loop.wav", [quiet(3.0), speech(2.2), quiet(3.0)])
