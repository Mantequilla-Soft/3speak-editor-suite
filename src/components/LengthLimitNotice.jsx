import { X, ExternalLink } from './icons'
import { MAX_TIMELINE_SECONDS, PRO_MAX_SHORT_SECONDS, RENDER_KIND, atMostText, formatLength } from '../utils/limits'
import { isAudioMode } from '../utils/editorMode'
import { useT } from '../i18n'

/**
 * Shown after an import leaves the timeline longer than a short may be.
 * The footage stays whole; rendering waits until the creator trims it down.
 * proUpsellUrl: the user is known to be free (not 3Speak Pro), so a Short that
 * would fit Pro's 3 minutes says so, with a link to the Pro page.
 */
function LengthLimitNotice({ length, onClose, proUpsellUrl = null }) {
  const { t } = useT()
  const upsell = !!proUpsellUrl && !isAudioMode && RENDER_KIND === 'short' && length <= PRO_MAX_SHORT_SECONDS + 0.01
  return (
    <div className="remix-picker-overlay" onClick={onClose}>
      <div
        className="remix-picker length-notice"
        role="dialog"
        aria-modal="true"
        aria-labelledby="length-notice-title"
        onClick={e => e.stopPropagation()}
      >
        <div className="remix-picker-header">
          <span className="remix-picker-icon-spacer" />
          <h3 id="length-notice-title">{t('notices.length.title', { length: formatLength(length) })}</h3>
          <button className="remix-picker-icon-btn" onClick={onClose} title={t('common.close')}>
            <X size={16} />
          </button>
        </div>
        <p className="length-notice-text">
          {t(isAudioMode ? 'notices.length.bodyAudio' : 'notices.length.body', { atMost: atMostText(), limitAt: formatLength(MAX_TIMELINE_SECONDS) })}
        </p>
        {upsell && (
          <p className="length-notice-text length-notice-pro">
            {t('pro.longerShorts')}{' '}
            <a href={proUpsellUrl} target="_blank" rel="noopener noreferrer">{t('pro.landscape.get')} <ExternalLink size={12} /></a>
          </p>
        )}
        <button className="length-notice-ok" onClick={onClose} autoFocus>{t('common.gotIt')}</button>
      </div>
    </div>
  )
}

export default LengthLimitNotice
