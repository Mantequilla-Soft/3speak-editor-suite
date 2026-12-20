/**
 * How long a video render of these tracks is: where the last clip on any track ends. The render
 * (services/ffmpeg.js) cuts its output to exactly this, and the Shorts length check (proGate.js)
 * measures it with this same function, so the check and the render can never disagree, whatever
 * a request sends. Same sum as the editor's getTimelineEnd (src/utils/limits.js).
 */
export function timelineEnd(tracks) {
  let end = 0
  for (const track of Array.isArray(tracks) ? tracks : []) {
    for (const clip of Array.isArray(track?.clips) ? track.clips : []) {
      if (!clip) continue
      end = Math.max(end, (clip.timelinePosition || 0) + (clip.endTime - clip.startTime))
    }
  }
  return end
}
