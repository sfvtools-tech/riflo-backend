import { fileURLToPath } from 'node:url';

/** The sound effects the graphics model may place: what each sounds like, what it is for, and when its loudest moment falls (seconds from the file's start). Files and credits are in ../sfx/. */
export const sounds = {
  whoosh_fast: { about: 'fast whoosh, loudest right at the start, 0.3 s', use: 'a quick cut or a graphic snapping in', peak: 0.044 },
  whoosh_in: { about: 'short airy whoosh that builds, 0.2 s', use: 'a graphic sliding in, a camera push-in', peak: 0.103 },
  sweep: { about: 'soft long sweep, loudest near its end, 0.4 s', use: 'a slow layout change or reframe', peak: 0.306 },
  whoosh_out: { about: 'short airy whoosh that fades away, 0.1 s', use: 'a graphic leaving', peak: 0.061 },
  paper_slide: { about: 'paper sliding, 0.3 s', use: 'a card sliding off or across', peak: 0.239 },
  blip: { about: 'soft select blip, 0.3 s', use: 'a small label or item appearing', peak: 0.014 },
  key_tick: { about: 'single keyboard key tick, very short', use: 'a list item or bullet appearing', peak: 0.009 },
  click: { about: 'mouse click, very short', use: 'a pointer or button pressed on screen', peak: 0.006 },
  tick: { about: 'short clean synthetic tick, very short', use: 'a list item or bullet appearing', peak: 0.004 },
  tick_run: { about: 'fast run of ticks, 0.7 s', use: 'a number counting up', peak: 0.169 },
  typing: { about: 'mechanical typing, 0.3 s', use: 'text typing on, a list filling in', peak: 0.02 },
  rise_breath: { about: 'breathy rise, 1.5 s, loudest at its end', use: 'build-up that ends on a reveal', peak: 1.42 },
  rise_tone: { about: 'tonal rise, 1.1 s, loudest at its end', use: 'build-up that ends on a reveal', peak: 1.047 },
  rise_hit: { about: 'rise that ends in a hit, 1.2 s', use: 'build-up that lands hard on a reveal', peak: 1.175 },
  shimmer: { about: 'sparkly shimmer, 0.9 s', use: 'something new or shiny appearing', peak: 0.064 },
  glint: { about: 'quick blade-like shine, 0.3 s', use: 'a glint passing over a highlight', peak: 0.172 },
  sting: { about: 'reveal sting, 0.8 s', use: 'a big reveal or answer', peak: 0.633 },
  ding: { about: 'bell ding, 0.2 s', use: 'marking a key point', peak: 0.006 },
  chime: { about: 'cinematic success chime, 0.9 s', use: 'a result or a win', peak: 0.221 },
  ping: { about: 'short bright ping, 0.7 s with tail', use: 'a small highlight or underline', peak: 0.077 },
  done_click: { about: 'success click, 0.3 s', use: 'a checkmark or something done', peak: 0.013 },
  logo: { about: 'logo sting, 0.4 s', use: 'a brand or logo appearing', peak: 0.296 },
  expand: { about: 'cinematic expand, 0.6 s', use: 'a panel or graphic growing', peak: 0.154 },
  shutter: { about: 'camera shutter, 0.3 s', use: 'a photo or screenshot appearing', peak: 0.1 },
  thud: { about: 'soft drop thud, 0.2 s', use: 'an object landing', peak: 0.029 },
} as const;

export type SoundName = keyof typeof sounds;
export const soundNames = Object.keys(sounds) as SoundName[];
export const soundFile = (name: SoundName) => fileURLToPath(new URL(`../sfx/${name}.wav`, import.meta.url));
/** The list as the graphics model reads it. */
export const soundList = soundNames.map(name => `- ${name}: ${sounds[name].about}. For ${sounds[name].use}.`).join('\n');
