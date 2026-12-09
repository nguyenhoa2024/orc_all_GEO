'use strict';
// Circuit breaker cho AI provider: lỗi liên tiếp ≥ N → mở mạch (bỏ qua AI) trong cooldown,
// sau đó cho 1 request thử (half-open). OCR vẫn trả kết quả khi mạch mở.
class Breaker {
  constructor({ fails, cooldownMs }) { Object.assign(this, { fails, cooldownMs }); this.state = 'closed'; this.count = 0; this.openedAt = 0; this.trial = false; }
  allow() {
    if (this.state === 'closed') return true;
    if (this.state === 'open' && Date.now() - this.openedAt >= this.cooldownMs) { this.state = 'half_open'; this.trial = false; }
    if (this.state === 'half_open' && !this.trial) { this.trial = true; return true; }
    return false;
  }
  success() { this.state = 'closed'; this.count = 0; this.trial = false; }
  failure() {
    this.count++;
    if (this.state === 'half_open' || this.count >= this.fails) { this.state = 'open'; this.openedAt = Date.now(); this.trial = false; }
  }
  snapshot() { return { state: this.state, consecutive_failures: this.count, opened_at: this.openedAt || null }; }
}
module.exports = { Breaker };
