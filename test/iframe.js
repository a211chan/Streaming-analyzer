// 同じポートで、ホスト名だけ変えて別オリジンにする（localhost ⇔ 127.0.0.1）
const other = location.hostname === '127.0.0.1' ? 'localhost' : '127.0.0.1';
document.getElementById('f').src = `${location.protocol}//${other}:${location.port}/test/both.html`;
