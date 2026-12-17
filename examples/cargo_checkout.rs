use runtime_visualizer::{flush, trace_fn, trace_method};

struct Cart {
    total: i32,
}

impl Cart {
    fn add(&mut self, price: i32) -> i32 {
        trace_method!("Cart", "add", self, [total], (price), {
            self.total += subtotal(price, 2);
            self.total
        })
    }
}

fn subtotal(price: i32, quantity: i32) -> i32 {
    trace_fn!("subtotal", (price, quantity), { price * quantity })
}

fn main() {
    trace_fn!("main", {
        let mut cart = Cart { total: 0 };
        for price in [12, 8, 20] {
            println!("{}", cart.add(price));
        }
    });
    flush();
}
