import {useEffect, useRef} from 'react';
import type {ReactNode} from 'react';

export function Chick({className}: {className?: string}) {
  return <img className={className} src="/assets/cuit.svg" width="200" height="163" alt="" aria-hidden="true" />;
}

export function Brand({href = '/'}: {href?: string}) {
  return <a className="brand" href={href} aria-label="Cericuit, beranda">Cericuit<Chick /></a>;
}

export function Dialog({title, children, onClose, className}: {
  title: string; children: ReactNode; onClose: () => void; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog ref={ref} className={className} onCancel={event => {event.preventDefault(); onClose();}} aria-label={title}>
    <h2>{title}</h2>{children}
  </dialog>;
}

export function Failure({error}: {error: string}) {
  return error ? <p className="notice error" role="alert"><span aria-hidden="true">!</span> {error}</p> : null;
}
