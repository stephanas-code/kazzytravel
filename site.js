document.querySelectorAll('[data-year]').forEach(el => el.textContent = new Date().getFullYear());
const menuButton = document.querySelector('.mobile-menu');
const siteMenu = document.querySelector('.nav-links');
if (menuButton && siteMenu) {
  menuButton.addEventListener('click', () => {
    const open = siteMenu.classList.toggle('open');
    menuButton.setAttribute('aria-expanded', String(open));
    menuButton.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    menuButton.textContent = open ? '×' : '☰';
  });
  siteMenu.querySelectorAll('a').forEach(a => a.addEventListener('click', () => siteMenu.classList.remove('open')));
}
