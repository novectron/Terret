import type { NotificationSound } from "@terret/protocol";

let audio: AudioContext | undefined;

/** Use a short attack and decay so a background alert never starts with a click. */
export async function playSound(sound: NotificationSound) {
  if (sound === "off" || sound === "system") return;
  const context = audio ??= new AudioContext();
  if (context.state === "suspended") await context.resume();
  const tone = context.createOscillator();
  const gain = context.createGain();
  const start = context.currentTime;
  tone.frequency.setValueAtTime(sound === "bell" ? 660 : 440, start);
  tone.frequency.exponentialRampToValueAtTime(sound === "bell" ? 660 : 330, start + 0.2);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(0.075, start + 0.018);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.32);
  tone.connect(gain);
  gain.connect(context.destination);
  tone.onended = () => { tone.disconnect(); gain.disconnect(); };
  tone.start(start);
  tone.stop(start + 0.33);
}
