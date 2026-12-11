// Landing page behaviour: copy buttons, FAQ animation + FAQPage data, OS note.

// Copy the command next to each copy button.
for (const btn of document.querySelectorAll('.copy')) {
  btn.addEventListener('click', async () => {
    const text = btn.parentElement.querySelector('code').textContent;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = '복사됨';
    } catch {
      btn.textContent = '직접 복사해 주세요';
    }
    setTimeout(() => (btn.textContent = '복사'), 1500);
  });
}

// FAQ: <details> works without JS (keyboard too); this only animates the height
// with the same ease-out 300ms as the Figma prototype.
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
for (const d of document.querySelectorAll('.faq details')) {
  const summary = d.querySelector('summary');
  const answer = d.querySelector('.answer');
  summary.addEventListener('click', (e) => {
    if (reduce) return;
    e.preventDefault();
    if (d.open) {
      answer.style.height = answer.scrollHeight + 'px';
      requestAnimationFrame(() => (answer.style.height = '0px'));
      answer.addEventListener('transitionend', () => ((d.open = false), (answer.style.height = '')), { once: true });
    } else {
      d.open = true;
      answer.style.height = '0px';
      requestAnimationFrame(() => (answer.style.height = answer.scrollHeight + 'px'));
      answer.addEventListener('transitionend', () => (answer.style.height = ''), { once: true });
    }
  });
}

// FAQPage structured data, built from the visible questions so they never drift apart.
const faqLd = document.getElementById('faq-ld');
if (faqLd) {
  faqLd.textContent = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [...document.querySelectorAll('.faq details')].map((d) => ({
      '@type': 'Question',
      name: d.querySelector('summary').textContent.trim(),
      acceptedAnswer: { '@type': 'Answer', text: d.querySelector('.answer').textContent.trim() },
    })),
  });
}

// Only checked on macOS so far: say so on other systems instead of hiding it.
const note = document.getElementById('os-note');
const ua = navigator.userAgent;
if (note) {
  if (/Android|iPhone|iPad/i.test(ua)) {
    note.textContent = '컴퓨터에서 설치해요. 휴대폰에서는 이 링크를 나중에 컴퓨터로 열어 주세요.';
    note.hidden = false;
  } else if (/Windows|Linux/i.test(ua) && !/Mac/i.test(ua)) {
    note.textContent = '지금은 macOS에서 확인했어요. Windows·Linux에서도 Node.js 20이면 돌도록 만들었지만 아직 확인 전이에요.';
    note.hidden = false;
  }
}
