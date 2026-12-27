import { createPortal } from 'react-dom';
import './tracking-banner.css';

export interface TrackingBannerProps {
  readonly onChoose: (accepted: boolean) => void;
}

/** Hosted web app only. Not a modal: the app stays usable while it waits for an answer. */
export function TrackingBanner({ onChoose }: TrackingBannerProps): React.ReactElement {
  // Outside the app shell, whose phone layout scrolls and would carry it off screen.
  return createPortal(
    <section className="pm-tracking-banner" aria-labelledby="tracking-banner-title" data-testid="tracking-banner">
      <div className="pm-tracking-banner__copy">
        <h2 id="tracking-banner-title">Can we see how you use Vantage?</h2>
        <p>
          If you accept, creating a project shares usage data through PostHog, and we count your return visits.
          Everything you type and all text on screen is hidden.
        </p>
        <details>
          <summary>What’s shared</summary>
          <p>
            We can replay clicks and page layout, with all text hidden. We also see your browser, device type
            and approximate location. You can change your answer under Tracking choices in the menu.
          </p>
        </details>
      </div>
      <div className="pm-tracking-banner__actions">
        <button type="button" onClick={() => onChoose(false)}>Reject</button>
        <button type="button" onClick={() => onChoose(true)}>Accept</button>
      </div>
    </section>,
    document.body,
  );
}
