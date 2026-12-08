/* Sound check page: every game sound, old against new. */
(() => {
  const A = RT.Audio;
  const row = (host, name, note, hasOld, hasNew) => {
    const n = document.createElement('div'); n.className = 'name'; n.innerHTML = `${name}${note ? `<small>${note}</small>` : ''}`;
    const o = document.createElement('button'); o.textContent = 'Old'; o.disabled = !hasOld; o.onclick = () => A.preview(name, 'old');
    const w = document.createElement('button'); w.textContent = 'New'; w.className = 'new'; w.disabled = !hasNew; w.onclick = () => A.preview(name, 'new');
    host.append(n, o, w);
  };
  function render() {
    const got = A.loaded();
    const sfx = document.getElementById('sfx'), loops = document.getElementById('loops');
    sfx.innerHTML = ''; loops.innerHTML = '';
    for (const name of A.names()) row(sfx, name, '', true, got.sfx.includes(name));
    row(loops, 'engine', 'loop, 3 s preview', false, got.loops.includes('engine'));
    { const n = document.createElement('div'); n.className = 'name'; n.innerHTML = 'engine, driving<small>as in a race: up through the gears, lift off, brake (10 s)</small>';
      const o = document.createElement('button'); o.textContent = 'Old'; o.disabled = true;
      const w = document.createElement('button'); w.textContent = 'Play'; w.className = 'new'; w.disabled = !got.loops.includes('engine'); w.onclick = () => A.demoDrive();
      loops.append(n, o, w); }
    row(loops, 'skid', 'loop, 3 s preview', false, got.loops.includes('skid'));
    row(loops, 'music', '12 s preview', false, got.music);
    const n = got.sfx.length + got.loops.length + (got.music ? 1 : 0);
    document.getElementById('status').textContent = n ? `${n} recorded sounds loaded.` : 'No recorded sounds yet: everything plays the synthesized version.';
  }
  // audio can only start after a click, and files load once it has
  document.addEventListener('click', () => { A.unlock(); setTimeout(render, 1500); }, { once: true });
  A.unlock();
  render();
  setTimeout(render, 2500);
})();
