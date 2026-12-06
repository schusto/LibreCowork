import { useEffect, useRef } from 'react';
import { useRecoilState } from 'recoil';
import store from '~/store';

type TCustomAudioResult = { audioRef: React.MutableRefObject<HTMLAudioElement | null> };

export default function useCustomAudioRef({
  setIsPlaying,
  index = 0,
}: {
  setIsPlaying: (isPlaying: boolean) => void;
  /** Chat pane whose natural-end atom this element drives. */
  index?: number;
}): TCustomAudioResult {
  const [, setEndedNaturally] = useRecoilState(store.audioEndedNaturallyFamily(index));
  const audioRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    let lastTimeUpdate: number | null = null;
    let sameTimeUpdateCount = 0;

    const handleEnded = () => {
      setIsPlaying(false);
      /* Natural end: the reply finished playing by itself. Manual stops go
         through pauseGlobalAudio, which never sets this, so conversation
         mode can tell a finished turn from an interrupted one. */
      setEndedNaturally(true);
      console.log('global audio ended');
      if (audioRef.current) {
        URL.revokeObjectURL(audioRef.current.src);
      }
    };

    const handleStart = () => {
      setIsPlaying(true);
      console.log('global audio started');
    };

    const handlePause = () => {
      console.log('global audio paused');
    };

    const handleTimeUpdate = () => {
      if (audioRef.current) {
        const currentTime = audioRef.current.currentTime;

        if (currentTime === lastTimeUpdate) {
          sameTimeUpdateCount += 1;
        } else {
          sameTimeUpdateCount = 0;
        }

        lastTimeUpdate = currentTime;

        if (sameTimeUpdateCount >= 1) {
          console.log('Detected end of audio based on time update');
          audioRef.current.pause();
          handleEnded();
        }
      }
    };

    const audioElement = audioRef.current;

    if (audioRef.current) {
      audioRef.current.addEventListener('ended', handleEnded);
      audioRef.current.addEventListener('play', handleStart);
      audioRef.current.addEventListener('pause', handlePause);
      audioRef.current.addEventListener('timeupdate', handleTimeUpdate);
    }

    return () => {
      setEndedNaturally(false);
      if (audioElement) {
        audioElement.removeEventListener('ended', handleEnded);
        audioElement.removeEventListener('play', handleStart);
        audioElement.removeEventListener('pause', handlePause);
        audioElement.removeEventListener('timeupdate', handleTimeUpdate);
        URL.revokeObjectURL(audioElement.src);
      }
    };
  }, [setIsPlaying, setEndedNaturally]);

  return { audioRef };
}
