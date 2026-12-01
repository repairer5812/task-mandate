const video = document.getElementById("intro-sim");
const button = document.getElementById("intro-play");

if (video instanceof HTMLVideoElement && button instanceof HTMLButtonElement) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const showButton = () => {
    button.hidden = false;
  };
  const start = () => {
    video.muted = false;
    video.play()?.catch((error) => {
      console.warn("intro video", error);
      showButton();
    });
  };
  if (reduce) {
    video.removeAttribute("autoplay");
    video.pause();
    showButton();
  }
  button.addEventListener("click", start);
  video.addEventListener("play", () => {
    button.hidden = true;
  });
  window.setTimeout(() => {
    if (reduce) return;
    if (!video.paused && video.currentTime > 0) return;
    console.warn("intro video did not start", video.error?.code, video.paused, video.readyState);
    showButton();
  }, 3000);
}
