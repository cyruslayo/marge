import shieldDesktopImg from '../assets/screens-v2/marge-shield-desktop.png';
import shieldMobileImg from '../assets/screens-v2/marge-shield-mobile.png';
import voiceDesktopImg from '../assets/screens-v2/marge-voice-desktop.png';
import voiceMobileImg from '../assets/screens-v2/marge-voice-mobile.png';
import pulseDesktopImg from '../assets/screens-v2/marge-pulse-desktop.png';
import pulseMobileImg from '../assets/screens-v2/marge-pulse-mobile.png';
import { ResponsiveAppScreen } from './ResponsiveAppScreen';

export function InteractiveSolutionsSection() {
  return (
    <section
      id="solutions"
      aria-labelledby="solutions-heading"
      className="border-b border-[#E5DFD5] bg-[#FAF8F5] py-20 sm:py-28 lg:py-32"
    >
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <div className="max-w-2xl space-y-4">
          <p className="text-xs font-medium tracking-wide text-[#6B645F]">How Marge solves it</p>
          <h2
            id="solutions-heading"
            className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.1]"
            style={{
              fontSize: 'clamp(1.95rem, 3.2vw, 2.9rem)',
              textWrap: 'balance',
            }}
          >
            See the three mechanics that keep every chapter spoiler-free.
          </h2>
        </div>

        {/* 01. Spoiler Shield — real screen capture */}
        <div
          id="spoiler-shield"
          className="mt-16 grid grid-cols-1 gap-10 border-t border-[#E5DFD5] pt-14 lg:mt-20 lg:grid-cols-12 lg:items-center lg:gap-16 lg:pt-18 scroll-mt-20"
        >
          <div className="lg:col-span-5 space-y-5">
            <p className="text-xs font-medium tracking-wide text-[#B45309]">01. Spoiler Shield</p>
            <h3
              className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.12]"
              style={{
                fontSize: 'clamp(1.65rem, 2.5vw, 2.3rem)',
                textWrap: 'balance',
              }}
            >
              Read ahead or fall behind. Never ruin a twist.
            </h3>
            <p className="max-w-[44ch] text-[15px] leading-[1.68] text-[#5C554F]">
              Marge compares every friend’s note against your current reading position. Anything
              from a later chapter stays hidden until your eyes reach that page.
            </p>
            <p className="pt-1 text-xs font-medium text-[#6B645F]">
              Watch a friend’s notes unlock as you scroll down.
            </p>
          </div>

          <div className="lg:col-span-7">
            <ResponsiveAppScreen
              testId="spoiler-shield-demo"
              desktopSrc="/previews/v2/marge-shield-desktop.gif"
              mobileSrc="/previews/v2/marge-shield-mobile.gif"
              desktopReducedSrc={shieldDesktopImg}
              mobileReducedSrc={shieldMobileImg}
              alt="Looping demo of Marge Reader: a friend's margin note stays hidden until the page is turned, then unlocks on the next page"
              windowTitle="Marge Reader · Spoiler Shield"
              metaRight={<span>Screen demo</span>}
              fallbackTitle="Spoiler Shield"
              fallbackDetail="Notes stay behind your page until you catch up."
            />
          </div>
        </div>

        {/* 02. Voice Reactions — real screen capture */}
        <div
          id="voice-memos"
          className="mt-20 grid grid-cols-1 gap-10 border-t border-[#E5DFD5] pt-14 lg:mt-28 lg:grid-cols-12 lg:items-center lg:gap-16 lg:pt-18 scroll-mt-20"
        >
          <div className="order-2 lg:order-1 lg:col-span-7">
            <ResponsiveAppScreen
              testId="voice-reaction-demo"
              desktopSrc="/previews/v2/marge-voice-desktop.gif"
              mobileSrc="/previews/v2/marge-voice-mobile.gif"
              desktopReducedSrc={voiceDesktopImg}
              mobileReducedSrc={voiceMobileImg}
              alt="Looping demo of Marge Reader recording a short voice reaction, saving it into the margin, and playing it back"
              windowTitle="Marge Reader · Voice Reaction"
              metaRight={<span>Screen demo</span>}
              fallbackTitle="Voice Reactions"
              fallbackDetail="Record a spoken reaction on any highlighted passage."
            />
          </div>

          <div className="order-1 lg:order-2 lg:col-span-5 space-y-5">
            <p className="text-xs font-medium tracking-wide text-[#B45309]">02. Voice Reactions</p>
            <h3
              className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.12]"
              style={{
                fontSize: 'clamp(1.65rem, 2.5vw, 2.3rem)',
                textWrap: 'balance',
              }}
            >
              Hear a friend’s actual gasp at the page turn.
            </h3>
            <p className="max-w-[44ch] text-[15px] leading-[1.68] text-[#5C554F]">
              Some plot twists deserve more than a typed reply. Tap any highlighted passage to
              record a short spoken reaction—cached locally on your device so it plays even offline.
            </p>
            <p className="pt-1 text-xs font-medium text-[#6B645F]">
              Record a reaction from any passage, then play it back from the margin.
            </p>
          </div>
        </div>

        {/* 03. Chapter Pulse — real screen capture */}
        <div
          id="chapter-pulse"
          className="mt-20 grid grid-cols-1 gap-10 border-t border-[#E5DFD5] pt-14 lg:mt-28 lg:grid-cols-12 lg:items-center lg:gap-16 lg:pt-18 scroll-mt-20"
        >
          <div className="lg:col-span-5 space-y-5">
            <p className="text-xs font-medium tracking-wide text-[#B45309]">03. Chapter Pulse</p>
            <h3
              className="marge-font-source-serif font-semibold tracking-tight text-[#1C1917] leading-[1.12]"
              style={{
                fontSize: 'clamp(1.65rem, 2.5vw, 2.3rem)',
                textWrap: 'balance',
              }}
            >
              Feel friends on the page, never ahead.
            </h3>
            <p className="max-w-[44ch] text-[15px] leading-[1.68] text-[#5C554F]">
              Quiet chapter markers show who’s reading along tonight while keeping every note past
              your current chapter out of sight. Set the pace, vote on a chapter poll, and step into
              the Lounge when you finish.
            </p>
            <p className="pt-1 text-xs font-medium text-[#6B645F]">
              See the poll, the reading pace, and the Chapter Lounge in action.
            </p>
          </div>

          <div className="lg:col-span-7">
            <ResponsiveAppScreen
              testId="chapter-pulse-demo"
              desktopSrc="/previews/v2/marge-pulse-desktop.gif"
              mobileSrc="/previews/v2/marge-pulse-mobile.gif"
              desktopReducedSrc={pulseDesktopImg}
              mobileReducedSrc={pulseMobileImg}
              alt="Looping demo of Marge Chapter Pulse: reading goal and pacing, a chapter poll, and the Chapter Lounge"
              windowTitle="Chapter Pulse · The Glass Archipelago"
              metaRight={<span>Screen demo</span>}
              fallbackTitle="Chapter Pulse"
              fallbackDetail="See who's reading tonight and talk once you finish the chapter."
            />
          </div>
        </div>

        {/* 04–05. Supporting guarantees — airy, hairline-divided */}
        <div
          id="circles"
          className="mt-20 border-t border-[#E5DFD5] pt-14 lg:mt-28 lg:pt-18 scroll-mt-20"
        >
          <div className="grid grid-cols-1 gap-10 md:grid-cols-2 md:gap-12">
            <div className="space-y-4">
              <p className="text-xs font-medium text-[#B45309]">04. Edition Matching</p>
              <h3 className="marge-font-source-serif text-xl font-semibold text-[#1C1917]">
                Different editions, exact same sentence.
              </h3>
              <p className="text-sm leading-[1.65] text-[#5C554F]">
                Notes anchor to text fingerprints rather than brittle page numbers—so a UK
                paperback and a US edition stay perfectly aligned.
              </p>
              <div className="grid grid-cols-2 gap-2.5 pt-2 text-xs">
                <div className="rounded-lg border border-[#E5DFD5] bg-[#F5F1EB] p-3">
                  <p className="marge-tabular text-[11px] text-[#6B645F]">UK · p. 118</p>
                  <p className="marge-font-source-serif mt-1 text-[#1C1917]">
                    “…wrapped in{' '}
                    <mark className="rounded-[2px] bg-[#D97706]/25 px-0.5 text-inherit">
                      oiled linen
                    </mark>
                    …”
                  </p>
                </div>
                <div className="rounded-lg border border-[#DFCFAF] bg-[#FAF5EC] p-3">
                  <p className="marge-tabular text-[11px] font-medium text-[#B45309]">
                    US · p. 124 · Matched
                  </p>
                  <p className="marge-font-source-serif mt-1 text-[#1C1917]">
                    “…wrapped in{' '}
                    <mark className="rounded-[2px] bg-[#D97706]/25 px-0.5 text-inherit">
                      oiled linen
                    </mark>
                    …”
                  </p>
                </div>
              </div>
            </div>

            <div className="space-y-4">
              <p className="text-xs font-medium text-[#B45309]">05. Local-First Privacy</p>
              <h3 className="marge-font-source-serif text-xl font-semibold text-[#1C1917]">
                Your books stay on your device.
              </h3>
              <p className="text-sm leading-[1.65] text-[#5C554F]">
                EPUB files are stored locally in your browser’s private storage. Read offline on
                flights, and export your full notebook to Markdown anytime.
              </p>
              <div className="rounded-lg border border-[#E5DFD5] bg-[#F5F1EB] p-3.5 pt-3 text-xs space-y-2">
                <div className="flex items-center justify-between text-[#1C1917]">
                  <span className="font-medium">The Glass Archipelago</span>
                  <span className="text-[#B45309]">On device</span>
                </div>
                <p className="text-[#5C554F] leading-relaxed">
                  No account required · Works offline · Only circle notes sync when invited.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
