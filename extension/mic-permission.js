const button = document.querySelector("#btn-mic-permission");
const status = document.querySelector("#mic-permission-status");

button.addEventListener("click", async (event) => {
  if (!event.isTrusted || button.disabled) return;
  button.disabled = true;
  status.textContent = "正在等待 Chrome 的麦克风授权…";
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    status.textContent = "麦克风已授权。可以关闭此页并返回 PageLens 使用语音输入。";
  } catch (error) {
    if (error.name === "NotAllowedError") {
      status.textContent = "麦克风访问被拒绝。请在 Chrome 的网站设置中允许 PageLens 使用麦克风，并检查系统是否允许 Chrome 使用麦克风，然后重试。";
    } else if (error.name === "NotFoundError" || error.name === "NotReadableError") {
      status.textContent = "无法打开麦克风。请检查设备连接和系统的麦克风设置，然后重试。";
    } else {
      status.textContent = "麦克风授权未完成。请检查 Chrome 的麦克风设置，然后重试。";
    }
    button.disabled = false;
  }
});
button.disabled = false;
