/* Dùng chung lựa chọn Sáng/Tối với Dashboard (localStorage 'admin_theme'). */
try { document.documentElement.setAttribute('data-bs-theme', localStorage.getItem('admin_theme') || 'light'); } catch (e) { /* bỏ qua */ }
