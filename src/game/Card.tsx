import { useLayoutEffect, useRef, useState } from 'react';
import type { RevealedCard } from '../../shared/protocol';
import { Chick } from '../ui';

interface CardProps {
  card: RevealedCard | null;
  drawable: boolean;
  onDraw: (keyboard: boolean) => void;
  serverNow: () => number;
  clockRevision: number;
  reduced: boolean;
  onRevealStart: (lead: number, duration: number, reduced: boolean) => void;
  onRevealEnd: () => void;
}

const frames: Keyframe[] = [
  [0, 0, 0, 0, 0, 1],
  [0.12, -4, 6, -6, 0, 0.96],
  [0.33, -31, -17, -15, 135, 1.04],
  [0.51, 0, -26, 9, 310, 1.09],
  [0.70, 13, -9, 5, 445, 1.07],
  [0.84, 0, 3, -2, 540, 0.97],
  [0.93, 0, -2, 1, 540, 1.02],
  [1, 0, 0, 0, 540, 1],
].map(([offset, x, y, z, angle, scale]) => ({
  offset,
  transform: `translate(${x}px,${y}%) rotateZ(${z}deg) rotateY(${angle}deg) scale(${scale})`,
  easing: 'ease-in-out',
}));

export function Card({ card, drawable, onDraw, serverNow, clockRevision, reduced, onRevealStart, onRevealEnd }: CardProps) {
  const element = useRef<HTMLDivElement>(null);
  const prompt = useRef<HTMLDivElement>(null);
  const [front, setFront] = useState(false);
  const [questionVisible, setQuestionVisible] = useState(false);
  const [settled, setSettled] = useState(false);
  const [sparkle, setSparkle] = useState(false);
  const [canScroll, setCanScroll] = useState(false);
  const landed = useRef(false);
  const audioStarted = useRef(false);
  const callbacks = useRef({ onRevealStart, onRevealEnd });
  callbacks.current = { onRevealStart, onRevealEnd };
  const start = card?.startAt;
  const duration = card?.duration;

  useLayoutEffect(() => {
    const node = element.current;
    if (!node || start === undefined || duration === undefined || landed.current) return;

    let animation: Animation | undefined;
    let landingTimer: number | undefined;
    let faceTimer: number | undefined;
    const end = start + duration;
    const faceTime = start + (reduced ? Math.max(0, duration - 120) : duration * 0.7);

    const showFace = () => {
      setQuestionVisible(true);
      if (reduced) {
        setFront(true);
        const remaining = end - serverNow();
        if (remaining > 0) {
          animation = node.animate(
            [{ opacity: 0.24 }, { opacity: 1 }],
            { duration: 120, delay: remaining - 120, fill: 'both', easing: 'ease-out' },
          );
        }
      }
    };
    const land = (animateSparkle: boolean) => {
      if (landed.current) return;
      landed.current = true;
      setFront(true);
      setQuestionVisible(true);
      setSettled(true);
      setSparkle(animateSparkle && !reduced);
      callbacks.current.onRevealEnd();
      // Keep the finished 3D transform in place until React commits the open face.
    };
    const visibilityChanged = () => {
      if (!document.hidden && serverNow() >= end) land(false);
    };

    const lead = start - serverNow();
    if (lead + duration <= 0) {
      land(false);
    } else {
      // A fresh clock sample can seek an in-flight card. Play remaining audio once.
      if (clockRevision > 0 && !audioStarted.current) {
        audioStarted.current = true;
        callbacks.current.onRevealStart(lead, duration, reduced);
      }
      if (!reduced) {
        animation = node.animate(frames, { duration, delay: lead, fill: 'both' });
      }
      const untilFace = faceTime - serverNow();
      if (untilFace <= 0) showFace();
      else {
        setQuestionVisible(false);
        if (reduced) setFront(false);
        faceTimer = window.setTimeout(showFace, untilFace);
      }
      landingTimer = window.setTimeout(() => land(!document.hidden), Math.max(0, end - serverNow()));
      document.addEventListener('visibilitychange', visibilityChanged);
    }

    return () => {
      animation?.cancel();
      window.clearTimeout(landingTimer);
      window.clearTimeout(faceTimer);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [clockRevision, duration, reduced, serverNow, start]);

  useLayoutEffect(() => {
    const question = prompt.current;
    if (!question || !settled) return;
    const update = () => setCanScroll(question.scrollTop + question.clientHeight < question.scrollHeight - 2);
    const observer = new ResizeObserver(update);
    update();
    observer.observe(question);
    question.addEventListener('scroll', update, { passive: true });
    return () => {
      observer.disconnect();
      question.removeEventListener('scroll', update);
    };
  }, [settled]);

  const state = card ? settled ? 'open' : 'revealing' : 'closed';
  const reading = settled && card && card.question.length > 120;

  return (
    <section className="cc-stage" aria-label="Tumpukan kartu" data-card-state={state}>
      <span className="cc-star" aria-hidden="true">✦</span>
      <span className="cc-star cc-star-pink" aria-hidden="true">✦</span>
      <div className="cc-deck">
        <div className="cc-pile cc-pile-pink" aria-hidden="true" />
        <div className="cc-pile cc-pile-yellow" aria-hidden="true" />
        <div className={`cc-card${front ? ' is-open' : ''}${reading ? ' is-reading' : ''}`} ref={element}>
          <div className="cc-face cc-back" aria-hidden="true">
            <b>✦　♡　✦</b>
            <Chick />
            <b>Cericuit</b>
          </div>
          <div className="cc-face cc-front" aria-hidden={!settled}>
            <span className="cc-card-caption" title={card?.category}><span>{card?.category || 'Yuk, cerita!'}</span></span>
            <div className="cc-question" role="region" aria-label="Teks pertanyaan" tabIndex={settled ? 0 : -1} ref={prompt}>
              {questionVisible ? card?.question : '♡'}
            </div>
            <div className="cc-card-footer">
              <Chick />
              {canScroll && <span className="cc-scroll-tip" aria-hidden="true">Gulir ↓</span>}
            </div>
          </div>
        </div>
        {drawable && <button className="cc-card-hit" aria-label="Ketuk untuk menarik kartu" onClick={event => onDraw(event.detail === 0)} />}
        {sparkle && <div className="cc-sparkle" aria-hidden="true"><span>✨</span><span>✨</span></div>}
      </div>
      <span className="cc-sr" aria-live="polite" aria-atomic="true">
        {settled && card ? `Pertanyaan. ${card.question}` : ''}
      </span>
    </section>
  );
}
