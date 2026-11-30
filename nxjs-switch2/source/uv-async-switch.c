// Socketless replacement for libuv's async.c (Switch 2).
//
// Horizon has no pipes, so the libuv port wakes the event loop through a loopback TCP socket pair: every
// finished thread pool job (image, audio and file reads) writes one byte to it, and libuv abort()s when
// that write or the matching read fails. Console sleep (or a lost network) can end the process's sockets,
// and then the first async job after waking up kills the whole application.
//
// The runtime only ever calls uv_run(UV_RUN_NOWAIT), once per frame, so nothing blocks in poll() and no
// wakeup is needed. The main loop calls nx_uv_async_dispatch() instead. Linked before libuv.a, this file
// defines all of async.o's symbols, so the archive member is not used.
#include <poll.h>
#include <sched.h>
#include <stddef.h>
#include <uv.h>

// Values of UV_HANDLE_ACTIVE / UV_HANDLE_REF (libuv src/uv-common.h).
#define NX_UV_ACTIVE 0x4u
#define NX_UV_REF 0x8u

void nx_uv_async_dispatch(uv_loop_t *loop);
void nx_uv_stop_signal_watcher(uv_loop_t *loop);

// hidden libuv internals, resolved by the static link
void uv__io_stop(uv_loop_t *loop, uv__io_t *w, unsigned int events);

static void queue_init(struct uv__queue *q) { q->next = q->prev = q; }

static void queue_insert_tail(struct uv__queue *h, struct uv__queue *q) {
	q->next = h;
	q->prev = h->prev;
	h->prev->next = q;
	h->prev = q;
}

static void queue_remove(struct uv__queue *q) {
	q->prev->next = q->next;
	q->next->prev = q->prev;
}

int uv_async_init(uv_loop_t *loop, uv_async_t *handle, uv_async_cb async_cb) {
	handle->loop = loop;
	handle->type = UV_ASYNC;
	handle->flags = NX_UV_REF;
	queue_insert_tail(&loop->handle_queue, &handle->handle_queue);
	handle->next_closing = NULL;
	handle->async_cb = async_cb;
	handle->pending = 0;
	handle->u.fd = 0;
	queue_insert_tail(&loop->async_handles, &handle->queue);
	handle->flags |= NX_UV_ACTIVE;
	loop->active_handles++;
	return 0;
}

// Any thread.
int uv_async_send(uv_async_t *handle) {
	if (__atomic_load_n(&handle->pending, __ATOMIC_RELAXED) != 0)
		return 0;
	__atomic_add_fetch(&handle->u.fd, 1, __ATOMIC_SEQ_CST); // busy
	__atomic_exchange_n(&handle->pending, 1, __ATOMIC_SEQ_CST);
	__atomic_sub_fetch(&handle->u.fd, 1, __ATOMIC_SEQ_CST);
	return 0;
}

// Loop thread, every frame: run the callbacks of all handles that were signalled.
void nx_uv_async_dispatch(uv_loop_t *loop) {
	struct uv__queue list;
	if (loop->async_handles.next == &loop->async_handles)
		return;
	// Move everything to a local list first: callbacks may add or close handles.
	list.next = loop->async_handles.next;
	list.prev = loop->async_handles.prev;
	list.next->prev = &list;
	list.prev->next = &list;
	queue_init(&loop->async_handles);
	while (list.next != &list) {
		struct uv__queue *q = list.next;
		uv_async_t *h = (uv_async_t *)((char *)q - offsetof(uv_async_t, queue));
		queue_remove(q);
		queue_insert_tail(&loop->async_handles, q);
		if (__atomic_exchange_n(&h->pending, 0, __ATOMIC_SEQ_CST) == 0)
			continue;
		if (h->async_cb)
			h->async_cb(h);
	}
}

// No signals or child processes exist here; without this its socket would still be polled every frame.
void nx_uv_stop_signal_watcher(uv_loop_t *loop) {
	uv__io_stop(loop, &loop->signal_io_watcher, POLLIN);
}

// ---- entry points used by the rest of libuv ----
void uv__async_io(uv_loop_t *loop, uv__io_t *w, unsigned int events) {
	(void)w;
	(void)events;
	nx_uv_async_dispatch(loop);
}

void uv__async_close(uv_async_t *handle) {
	__atomic_store_n(&handle->pending, 1, __ATOMIC_SEQ_CST); // no further sends
	while (__atomic_load_n(&handle->u.fd, __ATOMIC_SEQ_CST) != 0)
		sched_yield();
	queue_remove(&handle->queue);
	if (handle->flags & NX_UV_ACTIVE) {
		handle->flags &= ~NX_UV_ACTIVE;
		if (handle->flags & NX_UV_REF)
			handle->loop->active_handles--;
	}
}

void uv__async_stop(uv_loop_t *loop) { (void)loop; }

int uv__async_fork(uv_loop_t *loop) {
	(void)loop;
	return 0;
}
