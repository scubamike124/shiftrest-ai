/**
 * A Web Audio stream that never stops sending. Safari stops a MediaStreamAudioDestinationNode as
 * soon as nothing active is connected to it, and then nothing reaches the voice service, not even
 * silence, which it needs to notice that the user has finished. A running source of zeros keeps it
 * going. `release` stops that source; until then this object must be kept.
 */
export function steadyStream(ctx: AudioContext) {
  const node = ctx.createMediaStreamDestination();
  const zeros = ctx.createConstantSource();
  zeros.offset.value = 0;
  zeros.connect(node);
  zeros.start();
  return {
    node,
    stream: node.stream,
    zeros,
    release() {
      zeros.stop();
      zeros.disconnect();
    },
  };
}
