// Chrome supplies Web Locks. Node 22, used by CI, needs an in-process stand-in
// that follows exclusive (default) and shared modes, including ifAvailable.
if (!navigator.locks) {
  const records = new Map();

  function recordFor(name) {
    let record = records.get(name);
    if (!record) {
      record = { exclusive: false, shared: 0, queue: [] };
      records.set(name, record);
    }
    return record;
  }

  function grantable(record, mode) {
    if (record.queue.length || record.exclusive) return false;
    if (mode === "exclusive" && record.shared > 0) return false;
    return true;
  }

  function pump(record) {
    while (record.queue.length) {
      const next = record.queue[0];
      if (next.mode === "exclusive") {
        if (record.shared > 0 || record.exclusive) return;
      } else if (record.exclusive) {
        return;
      }
      record.queue.shift();
      next.start();
      if (next.mode === "exclusive") return;
    }
  }

  function request(name, options, callback) {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    options = options || {};
    const mode = options.mode === "shared" ? "shared" : "exclusive";
    const record = recordFor(name);
    const release = () => {
      if (mode === "exclusive") record.exclusive = false;
      else record.shared -= 1;
      pump(record);
    };
    const invoke = async (lock) => {
      try {
        return await callback(lock);
      } finally {
        if (lock) release();
      }
    };

    if (grantable(record, mode)) {
      if (mode === "exclusive") record.exclusive = true;
      else record.shared += 1;
      return invoke({ name, mode });
    }
    if (options.ifAvailable) return invoke(null);
    return new Promise((resolve, reject) => {
      record.queue.push({
        mode,
        start() {
          if (mode === "exclusive") record.exclusive = true;
          else record.shared += 1;
          invoke({ name, mode }).then(resolve, reject);
        },
      });
    });
  }

  Object.defineProperty(navigator, "locks", { value: { request } });
}
