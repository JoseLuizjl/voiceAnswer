function shortcutParts(accelerator) {
  return String(accelerator || '').replace('CommandOrControl', 'Ctrl').split('+').map(part => {
    const labels = { Control: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Command: 'Cmd', Space: 'Space', Enter: 'Enter' };
    return labels[part] || part;
  });
}

function isLikelyQuestion(text) {
  const normalized = text.trim().toLocaleLowerCase('en-US');
  if (normalized.includes('?')) return true;
  return /^(quem|qual|quais|quando|quanto|quantos|onde|como|por que|porque|o que|será que|você pode|vocês podem|pode|podemos|devo|devemos|what|who|when|where|why|how|can|could|would|should|do|does|did|is|are|will)\b/i.test(normalized);
}

if (typeof module !== 'undefined') module.exports = { shortcutParts, isLikelyQuestion };
