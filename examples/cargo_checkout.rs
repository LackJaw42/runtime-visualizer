use runtime_visualizer::{flush, trace};

struct Cart {
    total: i32,
}

impl Cart {
    #[trace(Cart, total)]
    fn add(&mut self, price: i32) -> i32 {
        self.total += subtotal(price, 2);
        self.total
    }
}

#[trace]
fn subtotal(price: i32, quantity: i32) -> i32 {
    price * quantity
}

#[trace]
fn main() {
    let mut cart = Cart { total: 0 };
    for price in [12, 8, 20] {
        println!("{}", cart.add(price));
    }
    flush();
}
