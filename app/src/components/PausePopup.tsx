import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useI18n } from '../i18n';
import { href } from '../lib/router';

// "Orders are paused" popup, used while ORDERS_PAUSED is on (see site-config.ts).
// `open` is the click handler for whatever opens it; `popup` goes anywhere in the page.
// When the popup closes (Close, Esc or a tap outside it), focus goes back to that opener.
export function usePausePopup() {
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const open = (e: MouseEvent<HTMLElement>) => {
    e.preventDefault();
    setOpener(e.currentTarget);
  };
  const close = (restoreFocus: boolean) => {
    setOpener(null);
    if (restoreFocus) opener?.focus();
  };
  const popup = opener ? <PausePopup onClose={close} /> : null;
  return { open, popup };
}

// A native modal <dialog>: the browser keeps focus inside it, hides the page behind
// it from screen readers and closes it on Esc.
function PausePopup({ onClose }: { onClose: (restoreFocus: boolean) => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (!d.open) d.showModal();
    first.current?.focus();
  }, []);

  // A tap on the dimmed area around the card (the dialog itself, not its content) closes it.
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (e.target === e.currentTarget) e.currentTarget.close();
  };

  return (
    <dialog
      ref={dialog}
      className="pause-popup"
      aria-labelledby="pause-title"
      aria-describedby="pause-body"
      onClose={() => onClose(true)}
      onClick={onClick}
    >
      <div className="pause-popup__card">
        <h2 id="pause-title">{t('pause.title')}</h2>
        <p id="pause-body">{t('pause.body')}</p>
        <div className="actions">
          {/* Going to Log: the new page takes focus, so it does not go back to the opener. */}
          <a ref={first} className="btn btn--yellow" href={href('/log')} onClick={() => onClose(false)}>
            {t('home.cta_log')}
          </a>
          <button type="button" className="btn btn--outline" onClick={() => dialog.current?.close()}>
            {t('common.close')}
          </button>
        </div>
      </div>
    </dialog>
  );
}
