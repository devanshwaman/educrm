'use strict';
// Draw the CRM at desktop width and scale it to fit its column.
const frame = document.getElementById('crm');
function fit() {
  const box = frame.parentElement.getBoundingClientRect();
  const width = Math.max(1180, box.width);
  const scale = box.width / width;
  frame.style.width = `${width}px`;
  frame.style.height = `${box.height / scale}px`;
  frame.style.transform = `scale(${scale})`;
}
window.addEventListener('resize', fit);
fit();
