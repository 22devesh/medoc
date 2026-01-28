const TokenSource = Object.freeze({
  ONLINE: "ONLINE",
  WALK_IN: "WALK_IN",
  PAID_PRIORITY: "PAID_PRIORITY",
  FOLLOW_UP: "FOLLOW_UP",
  EMERGENCY: "EMERGENCY"
});

function priorityScore(source) {
  switch (source) {
    case TokenSource.EMERGENCY:
      return 100;
    case TokenSource.PAID_PRIORITY:
      return 80;
    case TokenSource.FOLLOW_UP:
      return 60;
    case TokenSource.ONLINE:
      return 40;
    case TokenSource.WALK_IN:
      return 20;
    default:
      return 0;
  }
}

module.exports = { TokenSource, priorityScore };

